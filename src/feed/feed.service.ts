import { createHash } from 'crypto';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Brackets, DataSource, In } from 'typeorm';
import { CreateMusicDto } from '../music/dto/create-music.dto';
import { CreateFeedDto } from './dto/create-feed.dto';
import { FeedEntity } from './entities/feed.entity';
import { RecordService } from '../record/record.service';
import { RecordFileEntity } from '../record/entities/record-file.entity';
import { FeedLikeEntity } from '../like/entities/feed-like.entity';
import { BookmarkEntity } from '../bookmark/entities/bookmark.entity';
import { RecordEntity } from '../record/entities/record.entity';
import { UpdateFeedDto } from './dto/update-feed.dto';
import { UpdateProfileFeedsDto } from './dto/update-profile-feeds.dto';
import { MyFeedSort } from './dto/get-my-feed-query.dto';
import { BookmarkFeedFilter, BookmarkFeedSort } from './dto/get-bookmark-feed-query.dto';
import { Visibility } from './enums/visibility.enum';
import { FollowService } from '../follow/follow.service';
import { FollowEntity } from '../follow/entities/follow.entity';
import { R2Service } from '../storage/r2.service';
import { UserEntity } from '../user/entities/user.entity';
import { blockedBetweenSql, notBlockedBetweenSql } from '../block/block.sql';
import { SqlParams } from '../database/sql-params';
import { isRestrictedUser } from '../user/withdrawn-user';
import { RecommendationService } from '../recommendation/recommendation.service';
import { UserEventService } from '../user-event/user-event.service';
import { UserEventType } from '../user-event/enums/user-event.enum';

// 보관함 장르별 기록에서 빼는 장르. 한국/영어 스토어프런트 표기를 모두 둔다
const EXCLUDED_ARCHIVE_GENRES = ['음악', 'Music'];

// 피드 홈(전체·팔로잉)·북마크 목록에서 글쓴이(record.user 조인 별칭 user)가 지금 이용 제한 중이 아닌 글만 남긴다.
// withdrawn-user.ts isRestrictedUser 와 같은 기준: restricted_until 이 없으면 영구 제한, 지나면 제한 아님. :now 를 넘겨야 한다
const NOT_RESTRICTED_AUTHOR_SQL =
  '(user.restrictedAt IS NULL OR user.restrictedUntil <= :now)';

// 보관함 제목순: 노래 제목 첫 글자로 묶어 한글 → 영문 → 숫자 → 기호·기타 언어 순으로 둔다.
// 묶음 안에서는 DB collation 순서 (가~하, 대소문자 구분 없이 A~Z)
const TITLE_GROUP_SQL = `
  CASE
    WHEN music.music_title ~ '^[가-힣ㄱ-ㅎㅏ-ㅣ]' THEN 0
    WHEN music.music_title ~ '^[A-Za-z]' THEN 1
    WHEN music.music_title ~ '^[0-9]' THEN 2
    ELSE 3
  END
`;

// 보관함 검색어 → LIKE '%검색어%' 패턴. 앞뒤 공백을 빼고, 비면 undefined (검색 안 함).
// %, _ 는 와일드카드가 아닌 글자로 찾도록 이스케이프한다
const toKeywordLikePattern = (keyword?: string) => {
  const trimmed = keyword?.trim();
  if (!trimmed) return undefined;

  return `%${trimmed.replace(/[\\%_]/g, char => `\\${char}`)}%`;
};

// 보관함 내 기록 (getMyFeeds) 쿼리 한 줄
type MyFeedFileRow = {
  fileId: number;
  fileType: string;
  mimeType: string;
  fileKey: string;
};

type MyFeedRow = {
  feedId: number | string;
  visibility: Visibility;
  profileHidden: boolean;
  recordId: number | string;
  font: string;
  text: string | null;
  createdAt: Date;
  updatedAt: Date;
  musicId: number | string | null;
  externalId: string | null;
  musicTitle: string | null;
  musicArtist: string | null;
  musicArtwork: string | null;
  previewUrl: string | null;
  files: unknown;
};

@Injectable()
export class FeedService {
  // includeMeInAllFeed       GET /feed           내 글 포함
  // includeMeInFollowingFeed GET /feed/following 내 글 미포함
  private readonly includeMeInAllFeed = true;
  private readonly includeMeInFollowingFeed = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly recordService: RecordService,
    private readonly followService: FollowService,
    private readonly r2Service: R2Service,
    private readonly recommendationService: RecommendationService,
    private readonly userEventService: UserEventService,
  ) { }

  async createFeed(userId: number, dto: CreateFeedDto) {
    const music = this.parseMusic(dto.music);

    /*
     * DB가 멀어서 왕복 한 번이 비싸므로,
     * 음악과 작성자는 트랜잭션 밖에서 동시에 불러옵니다.
     * 음악은 여러 글이 같이 쓰는 목록이라 글 저장이 실패해 남아도 괜찮습니다.
     */
    const [resolvedMusic, user] = await Promise.all([
      this.recordService.resolveMusic(music),
      this.dataSource.getRepository(UserEntity).findOne({
        where: { id: userId },
      }),
    ]);

    if (!user) {
      throw new NotFoundException('사용자를 찾을 수 없습니다.');
    }

    return this.dataSource.transaction(async manager => {
      const record = await this.recordService.createBaseRecord(manager, {
        userId,
        music: resolvedMusic,
        text: dto.text,
        font: dto.font,
      });

      /*
       * 업로드가 끝난 파일을 같은 트랜잭션에서 붙입니다.
       * 첨부가 실패하면 레코드도 함께 롤백되어 반쪽짜리 글이 남지 않습니다.
       */
      const files = await this.recordService.attachFiles(manager, {
        recordId: record.id,
        userId,
        files: dto.files ?? [],
        isNewRecord: true,
      });

      /*
       * 피드는 id만 있으면 되므로 저장 후 다시 읽어 오지 않습니다.
       */
      const insertResult = await manager
        .createQueryBuilder()
        .insert()
        .into(FeedEntity)
        .values({
          recordId: record.id,
          visibility: dto.visibility,
        })
        .updateEntity(false)
        // PG 에는 MySQL 의 insertId 가 없어서 RETURNING 으로 새 id 를 받는다 (raw = 넣은 행 목록)
        .returning('id')
        .execute();

      const feedId = Number((insertResult.raw as Array<{ id: string }>)[0].id);

      /*
       * 목록과 같은 형태로 새 글을 돌려주면
       * 앱이 다시 조회하지 않고 피드 맨 앞에 바로 넣을 수 있습니다.
       * 방금 저장한 값으로 조립해서 다시 조회하지 않습니다.
       * 새 글이라 좋아요·북마크는 모두 0이고 내 글이라 팔로우 여부도 없습니다.
       */
      const createdFeed = Object.assign(new FeedEntity(), {
        id: feedId,
        recordId: record.id,
        visibility: dto.visibility,
        record: Object.assign(record, {
          user,
          music: resolvedMusic,
          files,
        }),
      });

      return {
        message: '게시글이 생성되었습니다.',
        recordId: record.id,
        feedId,
        feed: this.formatFeedResponse(createdFeed),
      };
    });
  }

  // userId 가 없으면(로그인 전) 전체 공개 글만, 좋아요 · 북마크 · 팔로우는 모두 false 로 준다
  async getFeeds(params: {
    userId?: number;
    cursor?: number;
    limit?: number;
  }) {
    const { userId, cursor } = params;
    const limit = params.limit ?? 20;

    if (userId !== undefined && (!userId || Number.isNaN(userId))) {
      throw new BadRequestException('userId가 올바르지 않습니다.');
    }

    if (cursor !== undefined && (!cursor || Number.isNaN(cursor))) {
      throw new BadRequestException('cursor 값이 올바르지 않습니다.');
    }

    if (!limit || Number.isNaN(limit)) {
      throw new BadRequestException('limit 값이 올바르지 않습니다.');
    }

    const safeLimit = Math.min(Math.max(limit, 1), 50);
    const followingIds = userId
      ? await this.followService.getFollowingIds(userId)
      : [];

    const queryBuilder = this.dataSource
      .getRepository(FeedEntity)
      .createQueryBuilder('feed')
      .leftJoinAndSelect('feed.record', 'record')
      .leftJoinAndSelect('record.user', 'user')
      .leftJoinAndSelect('record.music', 'music')
      .leftJoinAndSelect('record.files', 'files')

      // 좋아요 총 개수
      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(feedLike.id)')
          .from(FeedLikeEntity, 'feedLike')
          .where('feedLike.feedId = feed.id');
      }, 'likeCount')

      // 내가 좋아요 눌렀는지
      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(myLike.id)')
          .from(FeedLikeEntity, 'myLike')
          .where('myLike.feedId = feed.id')
          .andWhere('myLike.userId = :userId');
      }, 'isLikedCount')

      // 내가 북마크했는지
      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(myBookmark.id)')
          .from(BookmarkEntity, 'myBookmark')
          .where('myBookmark.feedId = feed.id')
          .andWhere('myBookmark.userId = :userId');
      }, 'isBookmarkedCount')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(bookmark.id)')
          .from(BookmarkEntity, 'bookmark')
          .where('bookmark.feedId = feed.id');
      }, 'bookmarkCount')

      .where(
        new Brackets(qb => {
          // 1. 전체 공개 게시물
          qb.where('feed.visibility = :publicVisibility', {
            publicVisibility: Visibility.PUBLIC,
          });

          // 2. 내 게시물
          if (this.includeMeInAllFeed) {
            qb.orWhere(
              new Brackets(selfQb => {
                selfQb
                  .where('record.userId = :userId')
                  .andWhere('feed.visibility IN (:...selfVisibilities)', {
                    selfVisibilities: [
                      Visibility.PUBLIC,
                      Visibility.FOLLOWER,
                    ],
                  });
              }),
            );
          }

          // 3. 내가 팔로우한 사용자의 팔로워 공개 게시물
          if (followingIds.length > 0) {
            qb.orWhere(
              new Brackets(followQb => {
                followQb
                  .where('feed.visibility = :followVisibility', {
                    followVisibility: Visibility.FOLLOWER,
                  })
                  .andWhere('record.userId IN (:...followingIds)', {
                    followingIds,
                  });
              }),
            );
          }
        }),
      )
      // 내가 차단했거나 나를 차단한 사람의 글은 뺀다
      .andWhere(notBlockedBetweenSql(':userId', 'record.user_id'))
      // 운영자가 가린 글은 피드 홈에 띄우지 않는다
      .andWhere('feed.blindedAt IS NULL')
      // 이용 제한 중인 회원의 글은 피드 홈에 띄우지 않는다
      .andWhere(NOT_RESTRICTED_AUTHOR_SQL, { now: new Date() })
      // 로그인 전이면 NULL 이라 내 글 · 내 좋아요 · 내 북마크 · 차단 조건에 걸리지 않는다
      .setParameter('userId', userId ?? null)
      .orderBy('feed.id', 'DESC')
      .take(safeLimit + 1);

    if (cursor !== undefined) {
      queryBuilder.andWhere('feed.id < :cursor', { cursor });
    }

    const result = await queryBuilder.getRawAndEntities();
    const rawByFeedId = new Map<number, any>();

    result.raw.forEach(raw => {
      const feedId = Number(raw.feed_id);

      if (!rawByFeedId.has(feedId)) {
        rawByFeedId.set(feedId, raw);
      }
    });

    const feeds = result.entities.map(feed => {
      const raw = rawByFeedId.get(Number(feed.id));
      const authorId = Number(feed.record.user.id);

      return this.formatFeedResponse(feed, {
        likeCount: Number(raw?.likeCount ?? 0),
        bookmarkCount: Number(raw?.bookmarkCount ?? 0),
        isLiked: Number(raw?.isLikedCount ?? 0) > 0,
        isBookmarked: Number(raw?.isBookmarkedCount ?? 0) > 0,
        isFollowing: followingIds.includes(authorId),
      });
    });

    const hasNext = feeds.length > safeLimit;
    const items = hasNext ? feeds.slice(0, safeLimit) : feeds;
    const lastItem = items[items.length - 1];

    return {
      items,
      nextCursor: hasNext && lastItem ? lastItem.feedId : null,
      hasNext,
    };
  }

  /*
   * 추천 알고리즘 피드 (GET /feed/recommended). 순서는 RecommendationService 가 정하고 여기서는 카드만 만든다.
   * 응답 모양은 getFeeds 와 같지만 nextCursor 가 feedId 가 아닌 문자열이다.
   * 앱의 "추천" 탭이 쓰고, "최신" 탭은 getFeeds 를 쓴다. 동작 · 가중치는 src/recommendation/README.md
   */
  async getRecommendedFeeds(params: {
    userId?: number;
    cursor?: string;
    limit?: number;
  }) {
    const { userId, cursor } = params;
    const safeLimit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const followingIds = userId
      ? await this.followService.getFollowingIds(userId)
      : [];

    const page = await this.recommendationService.getRecommendedPage({
      userId,
      followingIds,
      cursor,
      limit: safeLimit,
    });

    const items = await this.findFeedCardsByIds(page.feedIds, userId, followingIds);

    return {
      items,
      nextCursor: page.nextCursor,
      hasNext: page.hasNext,
    };
  }

  // 정해진 순서의 feedId 들을 피드 홈 카드 모양으로. 볼 수 있는지는 부르는 쪽에서 이미 걸렀다.
  // 후보를 고른 뒤 카드를 만들기 전에 가려질 수 있어서, 운영자가 가린 글은 여기서 한 번 더 뺀다
  private async findFeedCardsByIds(
    feedIds: number[],
    userId: number | undefined,
    followingIds: number[],
  ) {
    if (feedIds.length === 0) return [];

    const result = await this.dataSource
      .getRepository(FeedEntity)
      .createQueryBuilder('feed')
      .leftJoinAndSelect('feed.record', 'record')
      .leftJoinAndSelect('record.user', 'user')
      .leftJoinAndSelect('record.music', 'music')
      .leftJoinAndSelect('record.files', 'files')
      .addSelect(subQuery => subQuery
        .select('COUNT(feedLike.id)')
        .from(FeedLikeEntity, 'feedLike')
        .where('feedLike.feedId = feed.id'), 'likeCount')
      .addSelect(subQuery => subQuery
        .select('COUNT(myLike.id)')
        .from(FeedLikeEntity, 'myLike')
        .where('myLike.feedId = feed.id')
        .andWhere('myLike.userId = :userId'), 'isLikedCount')
      .addSelect(subQuery => subQuery
        .select('COUNT(myBookmark.id)')
        .from(BookmarkEntity, 'myBookmark')
        .where('myBookmark.feedId = feed.id')
        .andWhere('myBookmark.userId = :userId'), 'isBookmarkedCount')
      .addSelect(subQuery => subQuery
        .select('COUNT(bookmark.id)')
        .from(BookmarkEntity, 'bookmark')
        .where('bookmark.feedId = feed.id'), 'bookmarkCount')
      .where('feed.id IN (:...feedIds)', { feedIds })
      .andWhere('feed.blindedAt IS NULL')
      .setParameter('userId', userId ?? null)
      .getRawAndEntities();

    const rawByFeedId = new Map<number, any>();
    result.raw.forEach(raw => {
      const feedId = Number(raw.feed_id);
      if (!rawByFeedId.has(feedId)) rawByFeedId.set(feedId, raw);
    });

    const feedById = new Map(result.entities.map(feed => [Number(feed.id), feed]));

    return feedIds.flatMap(feedId => {
      const feed = feedById.get(feedId);
      if (!feed) return [];

      const raw = rawByFeedId.get(feedId);
      return [this.formatFeedResponse(feed, {
        likeCount: Number(raw?.likeCount ?? 0),
        bookmarkCount: Number(raw?.bookmarkCount ?? 0),
        isLiked: Number(raw?.isLikedCount ?? 0) > 0,
        isBookmarked: Number(raw?.isBookmarkedCount ?? 0) > 0,
        isFollowing: followingIds.includes(Number(feed.record.user.id)),
      })];
    });
  }

  async getFollowingFeeds(params: {
    userId: number;
    cursor?: number;
    limit?: number;
  }) {
    const { userId, cursor } = params;
    const includeMe = this.includeMeInFollowingFeed;
    const limit = params.limit ?? 20;

    if (!userId || Number.isNaN(userId)) {
      throw new BadRequestException('userId가 올바르지 않습니다.');
    }

    if (cursor !== undefined && (!cursor || Number.isNaN(cursor))) {
      throw new BadRequestException('cursor 값이 올바르지 않습니다.');
    }

    if (!limit || Number.isNaN(limit)) {
      throw new BadRequestException('limit 값이 올바르지 않습니다.');
    }

    const safeLimit = Math.min(Math.max(limit, 1), 50);
    const followingIds = await this.followService.getFollowingIds(userId);

    const authorIds = includeMe
      ? Array.from(new Set([userId, ...followingIds]))
      : followingIds;

    if (authorIds.length === 0) {
      return {
        items: [],
        nextCursor: null,
        hasNext: false,
      };
    }

    const result = await this.dataSource
      .getRepository(FeedEntity)
      .createQueryBuilder('feed')
      .leftJoinAndSelect('feed.record', 'record')
      .leftJoinAndSelect('record.user', 'user')
      .leftJoinAndSelect('record.music', 'music')
      .leftJoinAndSelect('record.files', 'files')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(feedLike.id)')
          .from(FeedLikeEntity, 'feedLike')
          .where('feedLike.feedId = feed.id');
      }, 'likeCount')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(myLike.id)')
          .from(FeedLikeEntity, 'myLike')
          .where('myLike.feedId = feed.id')
          .andWhere('myLike.userId = :userId');
      }, 'isLikedCount')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(myBookmark.id)')
          .from(BookmarkEntity, 'myBookmark')
          .where('myBookmark.feedId = feed.id')
          .andWhere('myBookmark.userId = :userId');
      }, 'isBookmarkedCount')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(bookmark.id)')
          .from(BookmarkEntity, 'bookmark')
          .where('bookmark.feedId = feed.id');
      }, 'bookmarkCount')

      .where('record.userId IN (:...authorIds)', { authorIds })
      .andWhere('feed.visibility IN (:...visibleVisibilities)', {
        visibleVisibilities: [Visibility.PUBLIC, Visibility.FOLLOWER],
      })
      // 운영자가 가린 글은 피드 홈에 띄우지 않는다
      .andWhere('feed.blindedAt IS NULL')
      // 이용 제한 중인 회원의 글은 피드 홈에 띄우지 않는다
      .andWhere(NOT_RESTRICTED_AUTHOR_SQL, { now: new Date() })
      .andWhere(cursor ? 'feed.id < :cursor' : '1=1', { cursor })
      .setParameter('userId', userId)
      .orderBy('feed.id', 'DESC')
      .take(safeLimit + 1)
      .getRawAndEntities();

    const rawByFeedId = new Map<number, any>();

    result.raw.forEach(raw => {
      const feedId = Number(raw.feed_id);

      if (!rawByFeedId.has(feedId)) {
        rawByFeedId.set(feedId, raw);
      }
    });

    const feeds = result.entities.map(feed => {
      const raw = rawByFeedId.get(Number(feed.id));
      const authorId = Number(feed.record.user.id);

      return this.formatFeedResponse(feed, {
        likeCount: Number(raw?.likeCount ?? 0),
        bookmarkCount: Number(raw?.bookmarkCount ?? 0),
        isLiked: Number(raw?.isLikedCount ?? 0) > 0,
        isBookmarked: Number(raw?.isBookmarkedCount ?? 0) > 0,
        isFollowing: followingIds.includes(authorId),
      });
    });

    const hasNext = feeds.length > safeLimit;
    const items = hasNext ? feeds.slice(0, safeLimit) : feeds;
    const lastItem = items[items.length - 1];

    return {
      items,
      nextCursor: hasNext && lastItem ? lastItem.feedId : null,
      hasNext,
    };
  }

  // 없는 피드(삭제 · 탈퇴한 회원의 글)여도 404를 던지지 않고 페이지를 보여주고 앱으로 넘긴다.
  // 앱은 피드 상세 조회가 404 면 삭제된 피드 안내 Dialog를 띄운다. (프로필 공유 getUserShareMeta 와 같은 방식)
  async getFeedShareMeta(feedId: number) {
    const fallback = (description: string) => ({
      title: 'mongle',
      description,
      imageUrl: null,
      siteName: 'mongle',
    });

    if (!Number.isInteger(feedId) || feedId < 1) {
      return fallback('기록을 확인할 수 없어요.');
    }

    const feed = await this.dataSource
      .getRepository(FeedEntity)
      .createQueryBuilder('feed')
      .leftJoinAndSelect('feed.record', 'record')
      .leftJoinAndSelect('record.user', 'user')
      .leftJoinAndSelect('record.music', 'music')
      .where('feed.id = :feedId', { feedId })
      .getOne();

    if (!feed) {
      return fallback('기록을 확인할 수 없어요.');
    }

    // 운영자가 가린 글은 링크 미리보기에도 내용을 보여주지 않는다
    if (feed.blindedAt) {
      return {
        title: 'mongle',
        description: '운영정책에 따라 가려진 기록입니다.',
        imageUrl: null,
        siteName: 'mongle',
      };
    }

    if (feed.visibility !== Visibility.PUBLIC) {
      return {
        title: 'mongle',
        description: '공개 범위가 제한된 기록입니다.',
        imageUrl: null,
        siteName: 'mongle',
      };
    }

    const userCode = feed.record.user.userCode?.trim();
    const nickname = feed.record.user.nickname?.trim();

    const authorLabel = userCode
      ? `@${userCode}`
      : nickname || '사용자';

    const musicTitle =
      feed.record.music?.musicTitle?.trim() ?? '';

    const musicArtist =
      feed.record.music?.musicArtist?.trim() ?? '';

    const musicText = [
      musicTitle,
      musicArtist,
    ]
      .filter(Boolean)
      .join(' - ');

    const title = musicText
      ? `[mongle] ${authorLabel}님의 기록\n${musicText}`
      : `[mongle] ${authorLabel}님의 기록`;

    const recordText =
      feed.record.text
        ?.trim()
        .replace(/\s+/g, ' ') ?? '';

    const maxDescriptionLength = 70;

    const description =
      recordText.length > maxDescriptionLength
        ? `${recordText.slice(0, maxDescriptionLength)}…`
        : recordText;

    return {
      title,
      description:
        description || '음악과 함께 남긴 기록입니다.',
      imageUrl:
        feed.record.music?.musicArtwork ?? null,
      siteName: 'mongle',
    };
  }

  // 남의 글은 GET /feed 와 같은 기준으로 보여준다: 나만 보기 · 차단 사이는 404, 팔로워 공개는 팔로우 중일 때만.
  // userId 가 없으면(로그인 전) 전체 공개 글만 볼 수 있다
  async getFeedDetail(feedId: number, userId?: number) {
    if (!Number.isInteger(feedId) || feedId < 1) {
      throw new BadRequestException('feedId가 올바르지 않습니다.');
    }

    if (userId !== undefined && (!Number.isInteger(userId) || userId < 1)) {
      throw new BadRequestException('userId가 올바르지 않습니다.');
    }

    const result = await this.dataSource
      .getRepository(FeedEntity)
      .createQueryBuilder('feed')
      .leftJoinAndSelect('feed.record', 'record')
      .leftJoinAndSelect('record.user', 'user')
      .leftJoinAndSelect('record.music', 'music')
      .leftJoinAndSelect('record.files', 'files')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(feedLike.id)')
          .from(FeedLikeEntity, 'feedLike')
          .where('feedLike.feedId = feed.id');
      }, 'likeCount')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(myLike.id)')
          .from(FeedLikeEntity, 'myLike')
          .where('myLike.feedId = feed.id')
          .andWhere('myLike.userId = :userId');
      }, 'isLikedCount')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(myBookmark.id)')
          .from(BookmarkEntity, 'myBookmark')
          .where('myBookmark.feedId = feed.id')
          .andWhere('myBookmark.userId = :userId');
      }, 'isBookmarkedCount')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(bookmark.id)')
          .from(BookmarkEntity, 'bookmark')
          .where('bookmark.feedId = feed.id');
      }, 'bookmarkCount')

      .addSelect(blockedBetweenSql(':userId', 'record.user_id'), 'isBlocked')

      .where('feed.id = :feedId', { feedId })
      .setParameter('userId', userId ?? null)
      .getRawAndEntities();

    const feed = result.entities[0];

    if (!feed) {
      throw new NotFoundException('피드를 찾을 수 없습니다.');
    }

    const authorId = Number(feed.record.user.id);
    const isMine = authorId === userId;

    const raw = result.raw[0];
    let isFollowing = false;

    if (!isMine) {
      // 차단 사이(누가 차단했든)면 없는 글로 본다
      if (feed.visibility === Visibility.PRIVACY || Number(raw.isBlocked) > 0) {
        throw new NotFoundException('피드를 찾을 수 없습니다.');
      }

      const followingIds = userId
        ? await this.followService.getFollowingIds(userId)
        : [];
      isFollowing = followingIds.includes(authorId);

      if (
        feed.visibility === Visibility.FOLLOWER &&
        !isFollowing
      ) {
        throw new NotFoundException('피드를 찾을 수 없습니다.');
      }
    }

    return this.formatFeedResponse(feed, {
      likeCount: Number(raw.likeCount ?? 0),
      bookmarkCount: Number(raw.bookmarkCount ?? 0),
      isLiked: Number(raw.isLikedCount ?? 0) > 0,
      isBookmarked: Number(raw.isBookmarkedCount ?? 0) > 0,
      isFollowing,
    });
  }

  async updateFeed(
    feedId: number,
    userId: number,
    dto: UpdateFeedDto,
  ) {
    if (!feedId || Number.isNaN(feedId)) {
      throw new BadRequestException('feedId가 올바르지 않습니다.');
    }

    if (!userId || Number.isNaN(userId)) {
      throw new BadRequestException('userId가 올바르지 않습니다.');
    }

    if (
      dto.visibility !== undefined &&
      !Object.values(Visibility).includes(dto.visibility)
    ) {
      throw new BadRequestException('visibility 값이 올바르지 않습니다.');
    }

    const music = dto.music ? this.parseMusic(dto.music) : undefined;
    const deleteFileIds = this.parseDeleteFileIds(dto.deleteFileIds);

    return this.dataSource.transaction(async manager => {
      const feed = await manager
        .getRepository(FeedEntity)
        .createQueryBuilder('feed')
        .leftJoinAndSelect('feed.record', 'record')
        .leftJoinAndSelect('record.files', 'files')
        .where('feed.id = :feedId', { feedId })
        .andWhere('record.userId = :userId', { userId })
        .getOne();

      if (!feed) {
        throw new NotFoundException('수정할 피드를 찾을 수 없습니다.');
      }

      let isFeedChanged = false;

      if (dto.visibility !== undefined) {
        feed.visibility = dto.visibility;
        isFeedChanged = true;
      }

      await this.recordService.updateBaseRecord(manager, feed.record, {
        text: dto.text,
        music,
        font: dto.font,
        deleteFileIds,
        touch: true,
      });

      /*
       * 삭제를 먼저 반영한 뒤에 붙여야 최대 개수 계산이 맞습니다.
       */
      await this.recordService.attachFiles(manager, {
        recordId: feed.record.id,
        userId,
        files: dto.files ?? [],
      });

      if (isFeedChanged) {
        await manager.save(FeedEntity, feed);
      }

      return {
        message: '피드가 수정되었습니다.',
        feedId: feed.id,
        recordId: feed.record.id,
      };
    });
  }

  async deleteFeed(feedId: number, userId: number) {
    if (!feedId || Number.isNaN(feedId)) {
      throw new BadRequestException('feedId가 올바르지 않습니다.');
    }

    if (!userId || Number.isNaN(userId)) {
      throw new BadRequestException('userId가 올바르지 않습니다.');
    }

    return this.dataSource.transaction(async manager => {
      const feed = await manager
        .getRepository(FeedEntity)
        .createQueryBuilder('feed')
        .leftJoinAndSelect('feed.record', 'record')
        .where('feed.id = :feedId', { feedId })
        .andWhere('record.userId = :userId', { userId })
        .getOne();

      if (!feed) {
        throw new NotFoundException('삭제할 피드를 찾을 수 없습니다.');
      }

      await manager.delete(FeedLikeEntity, { feedId });
      await manager.delete(BookmarkEntity, { feedId });
      await manager.softDelete(FeedEntity, { id: feedId });

      return {
        message: '피드가 삭제되었습니다.',
        feedId,
      };
    });
  }

  async purgeDeletedFeeds(days = 30, limit = 100) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);

    return this.dataSource.transaction(async manager => {
      const feeds = await manager
        .getRepository(FeedEntity)
        .createQueryBuilder('feed')
        .withDeleted()
        .where('feed.deletedAt IS NOT NULL')
        .andWhere('feed.deletedAt <= :cutoff', { cutoff })
        .orderBy('feed.deletedAt', 'ASC')
        .limit(limit)
        .getMany();

      if (feeds.length === 0) {
        return {
          message: '물리 삭제할 피드가 없습니다.',
          targetCount: 0,
          deletedFeedCount: 0,
          deletedRecordFileCount: 0,
          deletedRecordCount: 0,
        };
      }

      const feedIds = feeds.map(feed => Number(feed.id));
      const recordIds = [
        ...new Set(feeds.map(feed => Number(feed.recordId))),
      ];

      await manager.delete(FeedLikeEntity, {
        feedId: In(feedIds),
      });

      await manager.delete(BookmarkEntity, {
        feedId: In(feedIds),
      });

      const feedDeleteResult = await manager.delete(FeedEntity, {
        id: In(feedIds),
      });

      const recordsToDelete = await manager.find(RecordEntity, {
        where: { id: In(recordIds) },
      });

      const userIdByRecordId = new Map(
        recordsToDelete.map((record) => [
          Number(record.id),
          Number(record.userId),
        ]),
      );

      const filesToDelete = await manager.find(RecordFileEntity, {
        where: { recordId: In(recordIds) },
      });

      const recordFileDeleteResult = await manager.delete(RecordFileEntity, {
        recordId: In(recordIds),
      });

      const recordDeleteResult = await manager.delete(RecordEntity, {
        id: In(recordIds),
      });

      /*
       * R2 삭제는 크론에 맡깁니다.
       * 여기서 바로 지우면 이 트랜잭션이 롤백됐을 때 객체만 사라집니다.
       */
      await this.recordService.detachFiles(
        manager,
        filesToDelete.map((file) => ({
          userId: userIdByRecordId.get(Number(file.recordId)) ?? 0,
          fileKey: file.fileKey,
          mimeType: file.mimeType,
        })),
      );

      return {
        message: '삭제 보관 기간이 지난 피드가 물리 삭제되었습니다.',
        targetCount: feeds.length,
        deletedFeedCount: feedDeleteResult.affected ?? 0,
        deletedRecordFileCount: recordFileDeleteResult.affected ?? 0,
        deletedRecordCount: recordDeleteResult.affected ?? 0,
      };
    });
  }

  async likeFeed(feedId: number, userId: number) {
    let changed = false;

    const result = await this.dataSource.transaction(async manager => {
      const feed = await manager.findOne(FeedEntity, {
        where: { id: feedId },
      });

      if (!feed) {
        throw new NotFoundException('피드를 찾을 수 없습니다.');
      }

      const existingLike = await manager.findOne(FeedLikeEntity, {
        where: {
          feedId,
          userId,
        },
      });

      if (existingLike) {
        return {
          message: '이미 좋아요한 피드입니다.',
          isLiked: true,
        };
      }

      const like = manager.create(FeedLikeEntity, {
        feedId,
        userId,
      });

      await manager.save(FeedLikeEntity, like);
      changed = true;

      return {
        message: '좋아요가 추가되었습니다.',
        isLiked: true,
      };
    });

    if (changed) {
      this.userEventService.recordServerEvent({ userId, type: UserEventType.LIKE, feedId });
    }

    return result;
  }

  async unlikeFeed(feedId: number, userId: number) {
    let changed = false;

    const result = await this.dataSource.transaction(async manager => {
      const feed = await manager.findOne(FeedEntity, {
        where: { id: feedId },
      });

      if (!feed) {
        throw new NotFoundException('피드를 찾을 수 없습니다.');
      }

      const existingLike = await manager.findOne(FeedLikeEntity, {
        where: {
          feedId,
          userId,
        },
      });

      if (!existingLike) {
        return {
          message: '이미 좋아요가 취소된 피드입니다.',
          isLiked: false,
        };
      }

      await manager.remove(FeedLikeEntity, existingLike);
      changed = true;

      return {
        message: '좋아요가 취소되었습니다.',
        isLiked: false,
      };
    });

    if (changed) {
      this.userEventService.recordServerEvent({ userId, type: UserEventType.UNLIKE, feedId });
    }

    return result;
  }

  async bookmarkFeed(feedId: number, userId: number) {
    let changed = false;

    const result = await this.dataSource.transaction(async manager => {
      const feed = await manager.findOne(FeedEntity, {
        where: { id: feedId },
      });

      if (!feed) {
        throw new NotFoundException('피드를 찾을 수 없습니다.');
      }

      const existingBookmark = await manager.findOne(BookmarkEntity, {
        where: {
          feedId,
          userId,
        },
      });

      if (existingBookmark) {
        return {
          message: '이미 북마크한 피드입니다.',
          isBookmarked: true,
        };
      }

      const bookmark = manager.create(BookmarkEntity, {
        feedId,
        userId,
      });

      await manager.save(BookmarkEntity, bookmark);
      changed = true;

      return {
        message: '북마크가 추가되었습니다.',
        isBookmarked: true,
      };
    });

    if (changed) {
      this.userEventService.recordServerEvent({ userId, type: UserEventType.BOOKMARK, feedId });
    }

    return result;
  }

  async unbookmarkFeed(feedId: number, userId: number) {
    let changed = false;

    const result = await this.dataSource.transaction(async manager => {
      const feed = await manager.findOne(FeedEntity, {
        where: { id: feedId },
      });

      if (!feed) {
        throw new NotFoundException('피드를 찾을 수 없습니다.');
      }

      const existingBookmark = await manager.findOne(BookmarkEntity, {
        where: {
          feedId,
          userId,
        },
      });

      if (!existingBookmark) {
        return {
          message: '이미 북마크가 취소된 피드입니다.',
          isBookmarked: false,
        };
      }

      await manager.remove(BookmarkEntity, existingBookmark);
      changed = true;

      return {
        message: '북마크가 취소되었습니다.',
        isBookmarked: false,
      };
    });

    if (changed) {
      this.userEventService.recordServerEvent({ userId, type: UserEventType.UNBOOKMARK, feedId });
    }

    return result;
  }

  /*
   * 보관함 - 내 기록 목록 (최근 기록, 장르 상세, 월 상세 공용)
   * 내 글이므로 공개 범위와 상관없이 모두 보여줍니다.
   * genre: 음악 장르 배열에 포함된 글만 / month: 한국 시간 기준 'YYYY-MM'
   * keyword: 노래 제목 또는 아티스트에 포함된 글만 (대소문자 구분 없음)
   * sort: latest(기본) / oldest 는 feedId 커서, title 은 제목이 겹칠 수 있어 offset 커서를 씁니다.
   * 프론트는 nextCursor 를 그대로 다시 보내면 됩니다.
   *
   * DB 가 서버와 다른 리전이라 왕복 한 번이 비쌉니다. 그래서 페이지 고르기와 상세를 쿼리 하나로 불러오고,
   * 보관함 카드에 필요한 컬럼만 가져옵니다 (작성자·좋아요·북마크 정보는 내려가지 않습니다).
   * 파일은 글마다 JSON 배열 하나로 묶어 글 한 개 = 행 한 개가 되게 합니다.
   */
  async getMyFeeds(params: {
    userId: number;
    cursor?: number;
    limit?: number;
    genre?: string;
    month?: string;
    sort?: MyFeedSort;
    keyword?: string;
  }) {
    const { userId, cursor, limit, genre, month, sort = 'latest' } = params;
    const keywordPattern = toKeywordLikePattern(params.keyword);

    const sql = new SqlParams();

    // 운영자가 가린 글(blinded_at)은 보관함 가림 카드 디자인이 나오기 전까지 빼 둔다
    const conditions = [
      `record.user_id = ${sql.add(userId)}`,
      'feed.deleted_at IS NULL',
      'feed.blinded_at IS NULL',
    ];

    if (genre !== undefined) {
      // 장르 배열(jsonb)에 그 장르 문자열이 들어 있는 글만
      conditions.push(`music.music_genre @> jsonb_build_array(${sql.add(genre)}::text)`);
    }

    if (month !== undefined) {
      const { start, end } = this.getKstMonthRange(month);

      conditions.push(`record.created_at >= ${sql.add(start)}`, `record.created_at < ${sql.add(end)}`);
    }

    if (keywordPattern !== undefined) {
      // MySQL 기본 정렬 규칙과 달리 PG 의 LIKE 는 대소문자를 구분해서 ILIKE 를 쓴다
      const keywordParam = sql.add(keywordPattern);

      conditions.push(`(music.music_title ILIKE ${keywordParam} OR music.music_artist ILIKE ${keywordParam})`);
    }

    return this.findFeedCardPage({ conditions, sql, cursor, limit, sort });
  }

  /*
   * 프로필 노래 커버 그리드 (내 프로필, 다른 사람 프로필 공용). ownerPublicId: 프로필 주인의 publicId
   * 프로필 게시글 편집에서 뺀 글(profile_hidden)은 누구에게도 보이지 않습니다.
   * 주인은 공개 범위와 상관없이 모두 보고, 다른 사람은 GET /feed 와 같은 규칙으로 봅니다
   * (전체 공개 + 팔로우 중이면 팔로워 공개, 비공개는 안 보임, 차단 사이면 모두 안 보임). 최신순, feedId 커서.
   * 사용자 찾기·팔로우 확인을 따로 하지 않고 쿼리 하나로 불러옵니다. 없는 사용자·이용 제한 중인 사용자면 빈 목록입니다.
   */
  // viewerId: 보는 사람. 로그인하지 않았으면 undefined 이고, NULL 로 넣어서
  // 내 글 · 팔로워 공개 · 차단 조건이 모두 걸리지 않아 전체 공개 글만 남는다
  async getProfileFeeds(params: {
    viewerId?: number;
    ownerPublicId: string;
    cursor?: number;
    limit?: number;
  }) {
    const { viewerId, ownerPublicId, cursor, limit } = params;
    const sql = new SqlParams();
    const viewer = sql.add(viewerId ?? null);

    return this.findFeedCardPage({
      conditions: [
        `record.user_id = (SELECT owner.id FROM "user" owner WHERE owner.public_id = ${sql.add(ownerPublicId)})`,
        // 이용 제한 중인 회원의 프로필은 게시물을 모두 숨긴다 (withdrawn-user.ts isRestrictedUser 와 같은 기준)
        `NOT EXISTS (
          SELECT 1 FROM "user" owner
          WHERE owner.id = record.user_id
            AND owner.restricted_at IS NOT NULL
            AND (owner.restricted_until IS NULL OR owner.restricted_until > ${sql.add(new Date())})
        )`,
        'feed.deleted_at IS NULL',
        // 운영자가 가린 글은 프로필 가림 카드 디자인이 나오기 전까지 빼 둔다
        'feed.blinded_at IS NULL',
        'feed.profile_hidden = false',
        `(
          record.user_id = ${viewer}
          OR feed.visibility = ${sql.add(Visibility.PUBLIC)}
          OR (
            feed.visibility = ${sql.add(Visibility.FOLLOWER)}
            AND EXISTS (
              SELECT 1 FROM follow
              WHERE follow.follower_id = ${viewer} AND follow.following_id = record.user_id
            )
          )
        )`,
        notBlockedBetweenSql(viewer, 'record.user_id'),
      ],
      sql,
      cursor,
      limit,
      sort: 'latest',
    });
  }

  /*
   * 프로필 게시글 편집 저장. 바꾼 글만 받습니다.
   * 내 글만 바뀌고, 남의 글·삭제된 글 id 는 무시합니다. 보이기·빼기를 쿼리 하나로 같이 바꿉니다.
   */
  async updateProfileFeeds(userId: number, dto: UpdateProfileFeedsDto) {
    const showFeedIds = [...new Set(dto.showFeedIds ?? [])];
    const hideFeedIds = [...new Set(dto.hideFeedIds ?? [])];

    if (showFeedIds.some(feedId => hideFeedIds.includes(feedId))) {
      throw new BadRequestException('같은 글을 보이기와 빼기에 함께 보낼 수 없습니다.');
    }

    const feedIds = [...showFeedIds, ...hideFeedIds];

    if (feedIds.length > 0) {
      const sql = new SqlParams();

      // hideFeedIds 에 있으면 true, 아니면(showFeedIds) false
      const profileHiddenSql = hideFeedIds.length > 0
        ? `feed.id = ANY(${sql.add(hideFeedIds)}::bigint[])`
        : 'false';

      // PG 의 UPDATE 는 JOIN 대신 FROM 으로 다른 테이블을 붙이고, SET 의 컬럼에는 테이블 이름을 붙이지 않는다
      await this.dataSource.query(
        `
        UPDATE feed
        SET profile_hidden = ${profileHiddenSql}
        FROM record
        WHERE record.id = feed.record_id
          AND record.user_id = ${sql.add(userId)}
          AND feed.deleted_at IS NULL
          AND feed.id = ANY(${sql.add(feedIds)}::bigint[])
        `,
        sql.values,
      );
    }

    return {
      showFeedIds,
      hideFeedIds,
    };
  }

  /*
   * 보관함 내 기록 · 프로필 커버 그리드 공용 목록 쿼리. conditions 는 AND 로 묶인다.
   * conditions 안의 값 자리($1 ...)는 sql 로 만든 것이어야 하고, 여기서 붙이는 자리도 sql 에 이어서 더한다.
   * sort: latest / oldest 는 feedId 커서, title 은 offset 커서
   */
  private async findFeedCardPage(params: {
    conditions: string[];
    sql: SqlParams;
    cursor?: number;
    limit?: number;
    sort: MyFeedSort;
  }) {
    const { cursor, sort, sql } = params;
    const conditions = [...params.conditions];
    const safeLimit = Math.min(Math.max(params.limit ?? 20, 1), 50);
    const offset = sort === 'title' ? cursor ?? 0 : 0;
    const isOldest = sort === 'oldest';

    if (sort !== 'title' && cursor !== undefined) {
      conditions.push(`feed.id ${isOldest ? '>' : '<'} ${sql.add(cursor)}`);
    }

    // 안쪽(페이지 고르기)과 바깥쪽(상세) 모두 같은 별칭을 쓰므로 정렬식을 그대로 같이 쓴다
    const orderBySql = sort === 'title'
      ? `${TITLE_GROUP_SQL} ASC, music.music_title ASC, feed.id DESC`
      : `feed.id ${isOldest ? 'ASC' : 'DESC'}`;

    const rows: MyFeedRow[] = await this.dataSource.query(
      `
      SELECT
        feed.id AS "feedId",
        feed.visibility AS visibility,
        feed.profile_hidden AS "profileHidden",
        record.id AS "recordId",
        record.font AS font,
        record.text AS text,
        record.created_at AS "createdAt",
        record.updated_at AS "updatedAt",
        music.id AS "musicId",
        music.external_id AS "externalId",
        music.music_title AS "musicTitle",
        music.music_artist AS "musicArtist",
        music.music_artwork AS "musicArtwork",
        music.preview_url AS "previewUrl",
        (
          SELECT json_agg(json_build_object(
            'fileId', record_file.id,
            'fileType', record_file.file_type,
            'mimeType', record_file.mime_type,
            'fileKey', record_file.file_key
          ))
          FROM record_file
          WHERE record_file.record_id = record.id
        ) AS files
      FROM (
        SELECT feed.id AS id
        FROM feed
        JOIN record ON record.id = feed.record_id
        LEFT JOIN music ON music.id = record.music_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY ${orderBySql}
        LIMIT ${sql.add(safeLimit + 1)} OFFSET ${sql.add(offset)}
      ) AS page
      JOIN feed ON feed.id = page.id
      JOIN record ON record.id = feed.record_id
      LEFT JOIN music ON music.id = record.music_id
      ORDER BY ${orderBySql}
      `,
      sql.values,
    );

    const hasNext = rows.length > safeLimit;
    const pageRows = rows.slice(0, safeLimit);
    const items = pageRows.map(row => this.formatMyFeedResponse(row));

    let nextCursor: number | null = null;

    if (hasNext) {
      nextCursor = sort === 'title'
        ? offset + safeLimit
        : Number(pageRows[pageRows.length - 1].feedId);
    }

    return {
      items,
      nextCursor,
      hasNext,
    };
  }

  /*
   * 보관함 - 장르별 기록
   * 한 곡에 장르가 여러 개면 그 글은 모든 장르에 들어갑니다.
   * 커버는 그 장르 곡들 커버 중 하나만 내려줍니다. 프론트가 앱 실행마다 만든 coverSeed 가 같으면
   * 보관함 홈·장르별 기록 어디서 불러도 같은 커버가 나옵니다. (월 목록도 같은 방식)
   * 정렬: 글 수 많은 순 → 최근에 쓴 장르 순
   * Apple Music 이 거의 모든 곡에 붙이는 '음악'(Music) 은 장르로 보지 않습니다.
   * limit 이 없으면 모든 장르를 내려줍니다.
   */
  async getMyFeedGenres(userId: number, limit?: number, coverSeed = '') {
    const sql = new SqlParams();

    // 장르 배열(jsonb)을 jsonb_array_elements_text 로 펼쳐 장르 하나 = 행 하나로 만든다.
    // 배열이 아닌 값(JSON null 등)을 펼치면 에러가 나서 빈 배열로 바꿔 넘긴다
    const rows: Array<{
      genre: string;
      feedCount: number | string;
      artworks: unknown;
    }> = await this.dataSource.query(
      `
      SELECT
        jt.genre AS genre,
        COUNT(DISTINCT feed.id) AS "feedCount",
        MAX(feed.id) AS "latestFeedId",
        json_agg(music.music_artwork) AS artworks
      FROM feed
      JOIN record ON record.id = feed.record_id
      JOIN music ON music.id = record.music_id
      CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(music.music_genre) = 'array' THEN music.music_genre ELSE '[]'::jsonb END
      ) AS jt(genre)
      WHERE record.user_id = ${sql.add(userId)}
        AND feed.deleted_at IS NULL
        AND feed.blinded_at IS NULL
        AND jt.genre IS NOT NULL
        AND jt.genre <> ''
        AND jt.genre <> ALL(${sql.add(EXCLUDED_ARCHIVE_GENRES)}::text[])
      GROUP BY jt.genre
      ORDER BY "feedCount" DESC, "latestFeedId" DESC
      ${limit ? `LIMIT ${sql.add(limit)}` : ''}
      `,
      sql.values,
    );

    const covers = this.pickSeededCovers(
      rows.map(row => ({ key: `genre:${row.genre}`, artworks: this.toArtworkList(row.artworks) })),
      coverSeed,
    );

    return {
      items: rows.map((row, index) => ({
        genre: row.genre,
        feedCount: Number(row.feedCount),
        artwork: covers[index],
      })),
    };
  }

  /*
   * 보관함 - 모든 기록의 월 목록
   * 글을 쓴 달만 내려갑니다. 월은 한국 시간 기준 'YYYY-MM', 최신 달부터.
   * 커버는 장르별 기록과 같이 coverSeed 로 그 달 곡들 커버 중 하나만 내려줍니다.
   * latestFeedId: 그 달의 가장 최신 글. 프론트는 cursor = latestFeedId + 1 로 GET /feed/me 를 불러
   * 중간 글을 건너뛰고 그 달부터 목록을 시작합니다.
   * keyword 가 있으면 노래 제목 또는 아티스트에 포함된 글만 셉니다 (그런 글이 없는 달은 빠짐).
   */
  async getMyFeedMonths(userId: number, limit?: number, coverSeed = '', keyword?: string) {
    const keywordPattern = toKeywordLikePattern(keyword);
    const sql = new SqlParams();
    let keywordSql = '';

    if (keywordPattern !== undefined) {
      const keywordParam = sql.add(keywordPattern);
      keywordSql = `AND (music.music_title ILIKE ${keywordParam} OR music.music_artist ILIKE ${keywordParam})`;
    }

    // created_at(timestamptz) 을 한국 시간으로 바꿔 'YYYY-MM' 으로 묶는다. 1 = SELECT 의 첫 번째 칸(month)
    const rows: Array<{
      month: string;
      feedCount: number | string;
      latestFeedId: number | string;
      artworks: unknown;
    }> = await this.dataSource.query(
      `
      SELECT
        to_char(record.created_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM') AS month,
        COUNT(*) AS "feedCount",
        MAX(feed.id) AS "latestFeedId",
        json_agg(music.music_artwork) AS artworks
      FROM feed
      JOIN record ON record.id = feed.record_id
      JOIN music ON music.id = record.music_id
      WHERE record.user_id = ${sql.add(userId)}
        AND feed.deleted_at IS NULL
        AND feed.blinded_at IS NULL
        ${keywordSql}
      GROUP BY 1
      ORDER BY 1 DESC
      ${limit ? `LIMIT ${sql.add(limit)}` : ''}
      `,
      sql.values,
    );

    const covers = this.pickSeededCovers(
      rows.map(row => ({ key: `month:${row.month}`, artworks: this.toArtworkList(row.artworks) })),
      coverSeed,
    );

    return {
      items: rows.map((row, index) => ({
        month: row.month,
        feedCount: Number(row.feedCount),
        latestFeedId: Number(row.latestFeedId),
        artwork: covers[index],
      })),
    };
  }

  /*
   * 보관함 - 북마크 목록
   * filter: all(기본) / following(내가 팔로우한 사람 글만, 내 글 제외)
   * sort: latest(기본, 최근에 북마크한 순) / oldest. 커서는 bookmark.id 입니다.
   * 북마크한 뒤 공개 범위가 바뀌거나 언팔로우해 지금 볼 수 없는 글, 차단 사이가 된 사람의 글, 삭제된 글은 빠집니다.
   */
  async getMyBookmarkedFeeds(params: {
    userId: number;
    cursor?: number;
    limit?: number;
    filter?: BookmarkFeedFilter;
    sort?: BookmarkFeedSort;
  }) {
    const { userId, cursor, filter = 'all', sort = 'latest' } = params;
    const safeLimit = Math.min(Math.max(params.limit ?? 20, 1), 50);

    // 1) 정렬·페이지에 해당하는 북마크만 먼저 고른다
    const pageQuery = this.dataSource
      .getRepository(BookmarkEntity)
      .createQueryBuilder('bookmark')
      .innerJoin('bookmark.feed', 'feed')
      .innerJoin('feed.record', 'record')
      .innerJoin('record.user', 'user')
      .select('bookmark.id', 'bookmarkId')
      .addSelect('feed.id', 'feedId')
      .where('bookmark.userId = :userId', { userId })
      .andWhere('feed.deletedAt IS NULL')
      // 운영자가 가린 글은 보관함 가림 카드 디자인이 나오기 전까지 빼 둔다
      .andWhere('feed.blindedAt IS NULL')
      // 이용 제한 중인 회원의 글도 뺀다 (피드 홈과 같은 기준)
      .andWhere(NOT_RESTRICTED_AUTHOR_SQL, { now: new Date() })
      .andWhere(notBlockedBetweenSql(':userId', 'record.user_id'))
      .limit(safeLimit + 1);

    // 팔로우 목록을 따로 불러오지 않고 쿼리 안에서 확인해 DB 왕복을 줄인다.
    // 서브쿼리는 바깥 별칭의 속성 이름을 바꿔 주지 않아서 컬럼 이름(record.user_id)으로 쓴다
    const isFollowingAuthor = `EXISTS ${pageQuery
      .subQuery()
      .select('1')
      .from(FollowEntity, 'follow')
      .where('follow.followerId = :userId')
      .andWhere('follow.followingId = record.user_id')
      .getQuery()}`;

    if (filter === 'following') {
      pageQuery
        .andWhere(isFollowingAuthor)
        .andWhere('feed.visibility IN (:...followVisibilities)', {
          followVisibilities: [Visibility.PUBLIC, Visibility.FOLLOWER],
        });
    } else {
      // GET /feed 와 같은 공개 범위: 전체 공개 / 내 글 / 팔로우한 사람의 팔로워 공개
      pageQuery.andWhere(
        new Brackets(qb => {
          qb.where('feed.visibility = :publicVisibility', {
            publicVisibility: Visibility.PUBLIC,
          });

          qb.orWhere(
            new Brackets(selfQb => {
              selfQb
                .where('record.userId = :userId')
                .andWhere('feed.visibility IN (:...selfVisibilities)', {
                  selfVisibilities: [Visibility.PUBLIC, Visibility.FOLLOWER],
                });
            }),
          );

          qb.orWhere(
            new Brackets(followQb => {
              followQb
                .where('feed.visibility = :followVisibility', {
                  followVisibility: Visibility.FOLLOWER,
                })
                .andWhere(isFollowingAuthor);
            }),
          );
        }),
      );
    }

    const isOldest = sort === 'oldest';

    pageQuery.orderBy('bookmark.id', isOldest ? 'ASC' : 'DESC');

    if (cursor !== undefined) {
      pageQuery.andWhere(isOldest ? 'bookmark.id > :cursor' : 'bookmark.id < :cursor', { cursor });
    }

    const pageRows: Array<{ bookmarkId: number | string; feedId: number | string }> =
      await pageQuery.getRawMany();
    const hasNext = pageRows.length > safeLimit;
    const pageItems = pageRows.slice(0, safeLimit).map(row => ({
      bookmarkId: Number(row.bookmarkId),
      feedId: Number(row.feedId),
    }));

    if (pageItems.length === 0) {
      return { items: [], nextCursor: null, hasNext: false };
    }

    const pageFeedIds = pageItems.map(item => item.feedId);

    // 2) 고른 글의 상세를 불러와 1) 의 순서대로 맞춘다
    const result = await this.dataSource
      .getRepository(FeedEntity)
      .createQueryBuilder('feed')
      .leftJoinAndSelect('feed.record', 'record')
      .leftJoinAndSelect('record.user', 'user')
      .leftJoinAndSelect('record.music', 'music')
      .leftJoinAndSelect('record.files', 'files')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(feedLike.id)')
          .from(FeedLikeEntity, 'feedLike')
          .where('feedLike.feedId = feed.id');
      }, 'likeCount')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(myLike.id)')
          .from(FeedLikeEntity, 'myLike')
          .where('myLike.feedId = feed.id')
          .andWhere('myLike.userId = :userId');
      }, 'isLikedCount')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(bookmark.id)')
          .from(BookmarkEntity, 'bookmark')
          .where('bookmark.feedId = feed.id');
      }, 'bookmarkCount')

      .addSelect(subQuery => {
        return subQuery
          .select('COUNT(follow.id)')
          .from(FollowEntity, 'follow')
          .where('follow.followerId = :userId')
          .andWhere('follow.followingId = record.user_id');
      }, 'isFollowingCount')

      .where('feed.id IN (:...pageFeedIds)', { pageFeedIds })
      .setParameter('userId', userId)
      .getRawAndEntities();

    const rawByFeedId = new Map<number, any>();

    result.raw.forEach(raw => {
      const feedId = Number(raw.feed_id);

      if (!rawByFeedId.has(feedId)) {
        rawByFeedId.set(feedId, raw);
      }
    });

    const feedById = new Map(result.entities.map(feed => [Number(feed.id), feed]));

    const items = pageItems.flatMap(({ bookmarkId, feedId }) => {
      const feed = feedById.get(feedId);
      if (!feed) return [];

      const raw = rawByFeedId.get(feedId);

      return [
        {
          ...this.formatFeedResponse(feed, {
            likeCount: Number(raw?.likeCount ?? 0),
            bookmarkCount: Number(raw?.bookmarkCount ?? 0),
            isLiked: Number(raw?.isLikedCount ?? 0) > 0,
            isBookmarked: true,
            isFollowing: Number(raw?.isFollowingCount ?? 0) > 0,
          }),
          bookmarkId,
        },
      ];
    });

    return {
      items,
      nextCursor: hasNext ? pageItems[pageItems.length - 1].bookmarkId : null,
      hasNext,
    };
  }

  // 사진 파일 확인 용도 코드
  // 음성도 이걸로 확인가능할듯
  async findRecordFileById(fileId: number) {
    const file = await this.dataSource.manager.findOne(RecordFileEntity, {
      where: {
        id: fileId,
      },
    });

    if (!file) {
      throw new NotFoundException('파일을 찾을 수 없습니다.');
    }

    return file;
  }

  private parseMusic(music: string): CreateMusicDto {
    try {
      return JSON.parse(music) as CreateMusicDto;
    } catch {
      throw new BadRequestException('music 형식이 올바르지 않습니다.');
    }
  }

  private formatFeedResponse(
    feed: FeedEntity,
    meta?: {
      likeCount?: number;
      bookmarkCount?: number;
      isLiked?: boolean;
      isBookmarked?: boolean;
      isFollowing?: boolean;
    },
  ) {
    // 운영자가 가린 글은 모양은 같게 두고 글 · 음악 · 사진만 비워서 내려준다 (작성자 본인에게도 같다).
    // 이용 제한 중인 회원의 글도 가린 글과 똑같이 내려줘서 피드 상세가 가림 화면을 띄운다
    // (피드 홈 · 북마크 목록에서는 아예 빠지므로 실제로는 상세에서만 쓰인다)
    const isBlinded = !!feed.blindedAt || isRestrictedUser(feed.record.user);

    return {
      feedId: feed.id,
      isBlinded,
      visibility: feed.visibility,
      font: feed.record.font,
      createdAt: feed.record.createdAt,
      updatedAt: feed.record.updatedAt,
      isEdited: this.isEdited(feed.record.createdAt, feed.record.updatedAt),

      user: {
        userId: feed.record.user.publicId,
        userCode: feed.record.user.userCode,
        nickname: feed.record.user.nickname,
        hasProfileImage: !!feed.record.user.profileImageKey,
        profileImageUrl: this.r2Service.getProfileImageUrl(feed.record.user),
        isFollowing: meta?.isFollowing ?? false,
      },

      record: {
        recordId: feed.record.id,
        text: isBlinded ? null : feed.record.text,
      },

      music: feed.record.music && !isBlinded
        ? {
          musicId: feed.record.music.id,
          externalId: feed.record.music.externalId,
          musicTitle: feed.record.music.musicTitle,
          musicArtist: feed.record.music.musicArtist,
          musicArtwork: feed.record.music.musicArtwork,
          previewUrl: feed.record.music.previewUrl,
        }
        : null,

      files: isBlinded ? [] :
        feed.record.files?.map(file => ({
          fileId: file.id,
          fileType: file.fileType,
          mimeType: file.mimeType,
          originalName: file.originalName,
          fileSize: file.fileSize,
          url: this.r2Service.getPublicUrl(file.fileKey),
        })) ?? [],

      likeCount: meta?.likeCount ?? 0,
      bookmarkCount: meta?.bookmarkCount ?? 0,
      isLiked: meta?.isLiked ?? false,
      isBookmarked: meta?.isBookmarked ?? false,
    };
  }

  // 보관함 내 기록 한 줄 (getMyFeeds). formatFeedResponse 와 같은 모양에서 작성자·좋아요·북마크만 뺐다
  private formatMyFeedResponse(row: MyFeedRow) {
    const files = this.toMyFeedFileList(row.files)
      .sort((a, b) => Number(a.fileId) - Number(b.fileId));

    return {
      feedId: row.feedId,
      visibility: row.visibility,
      // 프로필 게시글 편집에서 뺀 글이면 true
      profileHidden: row.profileHidden === true,
      font: row.font,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      isEdited: this.isEdited(row.createdAt, row.updatedAt),

      record: {
        recordId: row.recordId,
        text: row.text,
      },

      music: row.musicId !== null
        ? {
          musicId: row.musicId,
          externalId: row.externalId,
          musicTitle: row.musicTitle,
          musicArtist: row.musicArtist,
          musicArtwork: row.musicArtwork,
          previewUrl: row.previewUrl,
        }
        : null,

      files: files.map(file => ({
        fileId: file.fileId,
        fileType: file.fileType,
        mimeType: file.mimeType,
        url: this.r2Service.getPublicUrl(file.fileKey),
      })),
    };
  }

  // json_agg 결과. pg 드라이버는 배열로 주지만 문자열로 와도 읽는다. 파일이 없으면 NULL 이다
  private toMyFeedFileList(value: unknown): MyFeedFileRow[] {
    let list: unknown = value;

    if (typeof value === 'string') {
      try {
        list = JSON.parse(value);
      } catch {
        return [];
      }
    }

    return Array.isArray(list) ? (list as MyFeedFileRow[]) : [];
  }

  /*
   * 한국 시간 'YYYY-MM' 한 달을 DB(UTC) datetime 범위로 바꿉니다.
   * created_at 에 함수를 씌우지 않아야 인덱스를 탈 수 있습니다.
   */
  private getKstMonthRange(month: string) {
    const [year, monthIndex] = month.split('-').map(Number);
    const kstOffsetMs = 9 * 60 * 60 * 1000;

    // timestamptz 와 비교하므로 Date 그대로 넘긴다 (드라이버가 시간대를 붙여 보낸다)
    return {
      start: new Date(Date.UTC(year, monthIndex - 1, 1) - kstOffsetMs),
      end: new Date(Date.UTC(year, monthIndex, 1) - kstOffsetMs),
    };
  }

  /*
   * 장르·월 카드마다 커버를 하나씩 고른다. groups 는 화면에 보이는 순서대로 넘긴다.
   * - seed + 카드 key + 커버로 해시를 내서 작은 순으로 고른다 → seed 가 같으면 항상 같은 커버
   * - 앞 카드가 이미 쓴 커버는 피한다 (K-Pop·팝처럼 후보가 같은 장르가 같은 커버가 되지 않도록).
   *   후보를 다 앞 카드가 썼으면 그중 해시가 가장 작은 커버를 쓴다.
   * - 앞에서부터 고르므로 limit 이 달라도 앞쪽 카드 커버는 같다 (보관함 홈 8개 = 장르별 기록 앞 8개)
   */
  private pickSeededCovers(
    groups: Array<{ key: string; artworks: string[] }>,
    seed: string,
  ): Array<string | null> {
    const usedArtworks = new Set<string>();

    return groups.map(({ key, artworks }) => {
      const ranked = artworks
        .map(artwork => ({
          artwork,
          hash: createHash('md5').update(`${seed}:${key}:${artwork}`).digest('hex'),
        }))
        .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));

      const picked = ranked.find(({ artwork }) => !usedArtworks.has(artwork)) ?? ranked[0];
      if (!picked) return null;

      usedArtworks.add(picked.artwork);
      return picked.artwork;
    });
  }

  // json_agg 결과(배열, 문자열로 와도 읽는다) → 중복·빈 값 없는 커버 URL 목록
  private toArtworkList(value: unknown): string[] {
    let list: unknown = value;

    if (typeof value === 'string') {
      try {
        list = JSON.parse(value);
      } catch {
        return [];
      }
    }

    if (!Array.isArray(list)) {
      return [];
    }

    return [
      ...new Set(
        list.filter(
          (artwork): artwork is string =>
            typeof artwork === 'string' && artwork.trim() !== '',
        ),
      ),
    ];
  }

  private isEdited(createdAt?: Date, updatedAt?: Date) {
    if (!createdAt || !updatedAt) {
      return false;
    }

    return new Date(updatedAt).getTime() > new Date(createdAt).getTime();
  }

  private parseDeleteFileIds(value?: string | string[]): number[] {
    if (!value) {
      return [];
    }

    let rawValues: unknown[];

    if (Array.isArray(value)) {
      rawValues = value;
    } else {
      const trimmed = value.trim();

      if (!trimmed) {
        return [];
      }

      try {
        rawValues = trimmed.startsWith('[')
          ? JSON.parse(trimmed)
          : trimmed.split(',');
      } catch {
        throw new BadRequestException('deleteFileIds 형식이 올바르지 않습니다.');
      }
    }

    const ids = rawValues.map(id => Number(id));

    if (ids.some(id => !id || Number.isNaN(id))) {
      throw new BadRequestException('deleteFileIds 값이 올바르지 않습니다.');
    }

    return [...new Set(ids)];
  }
}