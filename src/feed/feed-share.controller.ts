import { Controller, Get, Header, Param } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FeedService } from './feed.service';
import { createSharePageHtml } from '../share/share-page';

// 공유 링크로 여는 웹페이지. 앱 밖(브라우저 · 메신저 미리보기)에서 열리므로 로그인을 확인하지 않는다.
@Controller('feed')
export class FeedShareController {
  constructor(
    private readonly feedService: FeedService,
    private readonly configService: ConfigService,
  ) {}

  @Get('share/:feedId')
  @Header('Content-Type', 'text/html; charset=utf-8')
  async getFeedSharePage(@Param('feedId') feedId: string) {
    const meta = await this.feedService.getFeedShareMeta(Number(feedId));

    return createSharePageHtml(
      this.configService,
      meta,
      `share?feedId=${encodeURIComponent(feedId)}`,
    );
  }
}
