import { Controller, Get, Header, Param } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserService } from './user.service';
import { createSharePageHtml } from '../share/share-page';

// 프로필 공유 링크({SHARE_BASE_URL}/user/share/:publicId)로 여는 웹페이지.
// 앱 밖(브라우저 · 메신저 미리보기)에서 열리므로 로그인을 확인하지 않는다.
// 없는 회원이어도 페이지를 보여주고 앱으로 넘긴다. 앱은 프로필 조회가 404 면 안내 Dialog를 띄운다.
@Controller('user')
export class UserShareController {
  constructor(
    private readonly userService: UserService,
    private readonly configService: ConfigService,
  ) {}

  @Get('share/:publicId')
  @Header('Content-Type', 'text/html; charset=utf-8')
  async getUserSharePage(@Param('publicId') publicId: string) {
    const meta = await this.userService.getUserShareMeta(publicId);

    return createSharePageHtml(
      this.configService,
      meta,
      `profile?userId=${encodeURIComponent(publicId)}`,
    );
  }
}
