import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Not, Repository } from 'typeorm';
import { UserEntity } from './entities/user.entity';
import { R2Service } from '../storage/r2.service';
import { UpdateUserDto } from './dto/update-user.dto';
import { isDuplicateEntryError } from '../database/db-error.util';
import { ProfileImageService } from './profile-image.service';
import { notBlockedBetweenSql } from '../block/block.sql';
import { DEFAULT_PROFILE_IMAGE_COUNT } from './default-profile-image';
import { FollowEntity } from '../follow/entities/follow.entity';
import { isUUID } from 'class-validator';
import {
  isRestrictedUser,
  isWithdrawnUser,
  WITHDRAWN_USER_NICKNAME,
} from './withdrawn-user';

@Injectable()
export class UserService {
  constructor(
    @InjectRepository(UserEntity)
    private readonly userRepository: Repository<UserEntity>,
    private readonly r2Service: R2Service,
    private readonly dataSource: DataSource,
    private readonly profileImageService: ProfileImageService,
  ) {}

  // 기본 프로필 사진 목록. 가입 화면이 하나를 랜덤으로 골라 미리 보여주고, 그 번호를 가입 요청에 보낸다
  getDefaultProfileImages() {
    return Array.from({ length: DEFAULT_PROFILE_IMAGE_COUNT }, (_, index) => ({
      no: index + 1,
      url: this.r2Service.getDefaultProfileImageUrl(index + 1),
    }));
  }

  async searchUsers(
    keyword: string,
    currentUserId: number,
    page: number = 1,
    limit: number = 20,
  ) {
    const searchKeyword = keyword?.trim() ?? '';

    if (!searchKeyword) {
      return await this.getDefaultRecipients(currentUserId, page, limit);
    }

    const skip = (page - 1) * limit;

    const users = await this.userRepository
      .createQueryBuilder('user')
      .select([
        'user.id',
        'user.publicId',
        'user.userCode',
        'user.nickname',
        'user.profileImageKey',
        'user.defaultProfileImageNo',
      ])
      .where(
        `
        (
          user.nickname ILIKE :keyword
          OR user.userCode ILIKE :keyword
        )
      `,
        {
          keyword: `%${searchKeyword}%`,
        },
      )
      .andWhere('user.withdrawnAt IS NULL')
      // 차단 사이인 사람에게는 편지를 보낼 수 없어서 검색에서도 뺀다
      .andWhere(notBlockedBetweenSql(':currentUserId', 'user.id'))
      .orderBy(
        `
        CASE
          WHEN user.id = :currentUserId THEN 0
          ELSE 1
        END
      `,
        'ASC',
      )
      .addOrderBy(
        `
        CASE
          WHEN user.nickname ILIKE :prefixKeyword THEN 0
          WHEN user.userCode ILIKE :prefixKeyword THEN 1
          WHEN user.nickname ILIKE :keyword THEN 2
          WHEN user.userCode ILIKE :keyword THEN 3
          ELSE 4
        END
      `,
        'ASC',
      )
      .addOrderBy('user.nickname', 'ASC')
      .addOrderBy('user.userCode', 'ASC')
      .addOrderBy('user.id', 'ASC')
      .setParameter('currentUserId', currentUserId)
      .setParameter('prefixKeyword', `${searchKeyword}%`)
      .setParameter('keyword', `%${searchKeyword}%`)
      .skip(skip)
      .take(limit + 1)
      .getMany();

    const hasNextPage = users.length > limit;
    const currentPageUsers = users.slice(0, limit);

    return {
      items: currentPageUsers.map((user) =>
        this.toRecipientResponse(user, currentUserId),
      ),
      page,
      nextPage: hasNextPage ? page + 1 : null,
      hasNextPage,
    };
  }

  // 앱이 보낸 publicId 를 서버 안에서 쓰는 user.id 로 바꾼다.
  // 탈퇴한 회원은 없는 회원으로 본다 (편지 보내기, 팔로우 대상이 될 수 없다)
  async getIdByPublicId(publicId: string): Promise<number> {
    const user = await this.userRepository.findOne({
      select: { id: true },
      where: { publicId, withdrawnAt: IsNull() },
    });

    if (!user) {
      throw new NotFoundException('사용자를 찾을 수 없습니다.');
    }

    return Number(user.id);
  }

  // 내 프로필 조회. 설정 > 계정 정보에서 연동된 계정을 보여주도록 provider / email 을 함께 준다.
  async getUserById(userId: number) {
    return this.getUserProfile({ id: userId }, true);
  }

  // 다른 사람 프로필 조회. 앱은 publicId 로만 회원을 가리킨다.
  // 탈퇴한 회원이면 닉네임을 '(탈퇴한 회원)'으로, 아이디 · 사진을 비우고 isWithdrawn 을 true 로 준다.
  // 프로필 주인이 나(viewerId)를 차단했으면 닉네임만 두고 아이디 · 사진을 비우고 hasBlockedMe 를 true 로 준다.
  // 앱은 두 경우 모두 탈퇴 회원 모양(닉네임만 다르게)으로 보여주고 게시물을 숨긴다.
  // viewerId: 보는 사람. 로그인하지 않았으면 undefined 다
  async getUserByPublicId(publicId: string, viewerId: number | undefined) {
    const withdrawnUser = await this.userRepository.findOne({
      select: { id: true, publicId: true },
      where: { publicId, withdrawnAt: Not(IsNull()) },
    });

    if (withdrawnUser) {
      return {
        userId: withdrawnUser.publicId,
        userCode: null,
        nickname: WITHDRAWN_USER_NICKNAME,
        hasProfileImage: false,
        profileImageUrl: null,
        isRestricted: false,
        isWithdrawn: true,
        hasBlockedMe: false,
      };
    }

    const profile = await this.getUserProfile({ publicId }, false);

    if (viewerId === undefined) {
      return { ...profile, isWithdrawn: false, hasBlockedMe: false };
    }

    const [{ blockCount }]: Array<{ blockCount: string }> =
      await this.dataSource.query(
        `SELECT COUNT(*) AS "blockCount" FROM user_block
          INNER JOIN "user" ON "user".id = user_block.blocker_id
          WHERE "user".public_id = $1 AND user_block.blocked_id = $2`,
        [publicId, viewerId],
      );

    if (Number(blockCount) === 0) {
      return { ...profile, isWithdrawn: false, hasBlockedMe: false };
    }

    return {
      userId: profile.userId,
      userCode: null,
      nickname: profile.nickname,
      hasProfileImage: false,
      profileImageUrl: null,
      isRestricted: false,
      isWithdrawn: false,
      hasBlockedMe: true,
    };
  }

  // 프로필 공유 웹페이지(GET /user/share/:publicId)의 미리보기 정보.
  // 로그인 없이 열리므로 이용 제한 · 탈퇴 · 없는 회원은 이름과 사진을 보여주지 않는다.
  // 없는 회원이어도 404 를 주지 않는다: 페이지가 앱으로 넘겨야 앱이 안내 Dialog를 띄울 수 있다
  async getUserShareMeta(publicId: string) {
    const fallback = (description: string) => ({
      title: 'mongle',
      description,
      imageUrl: null,
      siteName: 'mongle',
    });

    if (!isUUID(publicId)) {
      return fallback('프로필을 확인할 수 없어요.');
    }

    const user = await this.userRepository.findOne({
      select: {
        id: true,
        userCode: true,
        nickname: true,
        profileImageKey: true,
        defaultProfileImageNo: true,
        restrictedAt: true,
        restrictedUntil: true,
        withdrawnAt: true,
      },
      where: { publicId },
    });

    if (!user) {
      return fallback('프로필을 확인할 수 없어요.');
    }

    if (isWithdrawnUser(user)) {
      return fallback('탈퇴한 회원의 프로필입니다.');
    }

    if (isRestrictedUser(user)) {
      return fallback('운영정책에 따라 가려진 프로필입니다.');
    }

    const userCode = user.userCode?.trim();
    const nickname = user.nickname?.trim();
    const authorLabel = userCode ? `@${userCode}` : nickname || '사용자';

    return {
      title: `[mongle] ${authorLabel}님의 프로필`,
      description: `${nickname || authorLabel}님의 음악 기록을 mongle에서 만나보세요.`,
      imageUrl: this.r2Service.getProfileImageUrl(user),
      siteName: 'mongle',
    };
  }

  // 탈퇴한 회원은 찾지 않는다 (다른 사람 프로필 조회는 getUserByPublicId 에서 먼저 따로 처리한다)
  private async getUserProfile(
    where: { id: number } | { publicId: string },
    includeAccount: boolean,
  ) {
    const user = await this.userRepository.findOne({
      select: {
        id: true,
        publicId: true,
        provider: true,
        email: true,
        userCode: true,
        nickname: true,
        profileImageKey: true,
        defaultProfileImageNo: true,
        restrictedAt: true,
        restrictedUntil: true,
      },
      where: { ...where, withdrawnAt: IsNull() },
    });

    if (!user) {
      throw new NotFoundException('사용자를 찾을 수 없습니다.');
    }

    return {
      userId: user.publicId,
      userCode: user.userCode,
      nickname: user.nickname,

      hasProfileImage: !!user.profileImageKey,

      profileImageUrl: this.r2Service.getProfileImageUrl(user),

      // 이용 제한 중인 회원. 앱은 프로필을 제한 계정 모양으로 보여주고 게시물을 숨긴다
      isRestricted: isRestrictedUser(user),

      // email 은 못 받은 회원(카카오, 이메일 저장 전 애플 가입자)이면 null.
      // defaultProfileImageUrl 은 프로필 정보 편집에서 '기본 이미지로 변경'하면 보여줄 사진
      ...(includeAccount && {
        provider: user.provider,
        email: user.email,
        defaultProfileImageUrl: this.r2Service.getDefaultProfileImageUrl(
          user.defaultProfileImageNo,
        ),
      }),
    };
  }

  /**
   * 검색어 없이 수신인 선택 화면을 열었을 때의 목록.
   * 맨 앞에 나, 그 뒤로 내가 팔로우한 사람을 최근에 팔로우한 순으로 보여준다.
   * 나를 한 칸으로 쳐서 페이지를 나눈다 (1페이지는 나 + 팔로잉 limit - 1 명).
   */
  private async getDefaultRecipients(
    currentUserId: number,
    page: number,
    limit: number,
  ) {
    const followingOffset = Math.max((page - 1) * limit - 1, 0);
    const followingLimit = page === 1 ? limit - 1 : limit;

    let me: UserEntity | null = null;

    if (page === 1) {
      me = await this.userRepository
        .createQueryBuilder('user')
        .select([
          'user.id',
          'user.publicId',
          'user.userCode',
          'user.nickname',
          'user.profileImageKey',
          'user.defaultProfileImageNo',
        ])
        .where('user.id = :currentUserId', { currentUserId })
        .getOne();

      if (!me) {
        throw new NotFoundException('사용자를 찾을 수 없습니다.');
      }
    }

    // 탈퇴 · 차단하면 팔로우도 지워지지만, 편지를 보낼 수 없는 사람이 섞이지 않도록 한 번 더 거른다
    const followings = await this.userRepository
      .createQueryBuilder('user')
      .innerJoin(
        FollowEntity,
        'follow',
        'follow.followingId = user.id AND follow.followerId = :currentUserId',
      )
      .select([
        'user.id',
        'user.publicId',
        'user.userCode',
        'user.nickname',
        'user.profileImageKey',
        'user.defaultProfileImageNo',
      ])
      .where('user.withdrawnAt IS NULL')
      .andWhere(notBlockedBetweenSql(':currentUserId', 'user.id'))
      .setParameter('currentUserId', currentUserId)
      .orderBy('follow.id', 'DESC')
      .offset(followingOffset)
      .limit(followingLimit + 1)
      .getMany();

    const hasNextPage = followings.length > followingLimit;
    const currentPageUsers = [
      ...(me ? [me] : []),
      ...followings.slice(0, followingLimit),
    ];

    return {
      items: currentPageUsers.map((user) =>
        this.toRecipientResponse(user, currentUserId),
      ),
      page,
      nextPage: hasNextPage ? page + 1 : null,
      hasNextPage,
    };
  }

  /**
   * 프로필 수정. 보낸 항목만 한 트랜잭션으로 바꿔서, 하나라도 실패하면 아무것도 바뀌지 않는다.
   *
   * profileImageKey: 보내지 않으면 그대로, 새 키면 그 사진으로, null 이면 사진을 지워서 기본 사진으로.
   * 바꾸거나 지운 예전 사진은 대기표로 돌려서 정리 크론이 지운다.
   */
  async updateProfile(userId: number, dto: UpdateUserDto) {
    const changes: Partial<
      Pick<UserEntity, 'nickname' | 'userCode' | 'profileImageKey'>
    > = {};

    if (dto.nickname !== undefined) {
      changes.nickname = dto.nickname;
    }

    if (dto.userCode !== undefined) {
      changes.userCode = dto.userCode;
    }

    if (dto.profileImageKey !== undefined) {
      changes.profileImageKey = dto.profileImageKey;
    }

    if (Object.keys(changes).length === 0) {
      throw new BadRequestException('변경할 항목이 없습니다.');
    }

    // 내 아이디의 대소문자만 바꾸는 경우는 허용되도록 나는 빼고 확인한다
    if (
      dto.userCode !== undefined &&
      (await this.userRepository.existsBy({
        userCode: dto.userCode,
        id: Not(userId),
      }))
    ) {
      throw new ConflictException('이미 사용 중인 아이디입니다.');
    }

    // R2 요청이라 트랜잭션 밖에서 확인한다
    if (changes.profileImageKey) {
      await this.profileImageService.verifyUploaded(changes.profileImageKey);
    }

    try {
      await this.dataSource.transaction(async (manager) => {
        // 사진을 연달아 바꿔도 예전 키를 놓치지 않게 내 행을 잠그고 읽는다
        const user = await manager.findOne(UserEntity, {
          select: { id: true, profileImageKey: true },
          where: { id: userId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!user) {
          throw new NotFoundException('사용자를 찾을 수 없습니다.');
        }

        if (changes.profileImageKey !== undefined) {
          // 지금 사진과 같으면 바꾸지 않는다. 이미 붙은 키라 attach 하면 거절된다
          if (changes.profileImageKey === user.profileImageKey) {
            delete changes.profileImageKey;
          } else {
            if (changes.profileImageKey) {
              await this.profileImageService.attach(
                manager,
                changes.profileImageKey,
              );
            }

            if (user.profileImageKey) {
              await this.profileImageService.discard(
                manager,
                user.profileImageKey,
              );
            }
          }
        }

        if (Object.keys(changes).length > 0) {
          await manager.update(UserEntity, { id: userId }, changes);
        }
      });
    } catch (error) {
      // 위 확인과 저장 사이에 다른 사람이 같은 아이디를 가져간 경우
      if (isDuplicateEntryError(error)) {
        throw new ConflictException('이미 사용 중인 아이디입니다.');
      }

      throw error;
    }

    return this.getUserById(userId);
  }

  private toRecipientResponse(user: UserEntity, currentUserId: number) {
    return {
      id: user.publicId,
      userCode: user.userCode,
      nickname: user.nickname,
      hasProfileImage: !!user.profileImageKey,
      profileImageUrl: this.r2Service.getProfileImageUrl(user),
      isMe: String(user.id) === String(currentUserId),
    };
  }
}
