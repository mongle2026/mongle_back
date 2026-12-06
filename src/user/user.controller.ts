import {
  Body,
  Controller,
  Get,
  Patch,
  Post,
  Query,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  BadRequestException,
  DefaultValuePipe,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { UserService } from './user.service';
import { ProfileImageService } from './profile-image.service';
import { UpdateUserDto } from './dto/update-user.dto';
import { JwtAuthGuard, OptionalAuth } from '../auth/jwt-auth.guard';
import { CurrentUserId } from '../auth/current-user-id.decorator';
import { SignupOrJwtAuthGuard } from '../auth/signup-or-jwt-auth.guard';

@Controller('user')
export class UserController {
  constructor(
    private readonly userService: UserService,
    private readonly profileImageService: ProfileImageService,
  ) { }

  // 프로필 사진 업로드 URL. 가입 전에도 올릴 수 있도록 signupToken 으로도 부를 수 있다.
  // 올린 뒤 받은 key 를 가입 요청에 실어 보낸다.
  @Post('profile-image/upload-url')
  @UseGuards(SignupOrJwtAuthGuard)
  async createProfileImageUploadUrl() {
    return this.profileImageService.createUploadUrl();
  }

  // 기본 프로필 사진 목록 [{ no, url }]. 가입 전에 부르므로 로그인하지 않아도 된다
  @Get('default-profile-images')
  getDefaultProfileImages() {
    return this.userService.getDefaultProfileImages();
  }

  @Get('search')
  @UseGuards(JwtAuthGuard)
  async searchUsers(
    @Query('keyword') keyword: string = '',
    @CurrentUserId() currentUserId: number,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe)
    page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe)
    limit: number,
  ) {
    if (page < 1) {
      throw new BadRequestException('page는 1 이상이어야 합니다.');
    }

    if (limit < 1 || limit > 50) {
      throw new BadRequestException(
        'limit은 1 이상 50 이하여야 합니다.',
      );
    }

    return await this.userService.searchUsers(
      keyword,
      currentUserId,
      page,
      limit,
    );
  }

  // 내 닉네임 / 아이디 / 프로필 사진 수정. 보낸 항목만 한 번에 바꾼다
  @Patch('me')
  @UseGuards(JwtAuthGuard)
  async updateMe(
    @CurrentUserId() userId: number,
    @Body() dto: UpdateUserDto,
  ) {
    return this.userService.updateProfile(userId, dto);
  }

  // 공유 링크로 들어온 publicId 가 UUID 모양이 아니어도 없는 회원과 같게 404 를 준다
  // (앱은 404 면 '프로필을 확인할 수 없어요' Dialog 를 띄운다)
  // 로그인하지 않아도 볼 수 있다 (나를 차단했는지는 보지 않는다)
  @Get(':id')
  @UseGuards(JwtAuthGuard)
  @OptionalAuth()
  async getUser(
    @CurrentUserId() userId: number | undefined,
    @Param(
      'id',
      new ParseUUIDPipe({ errorHttpStatusCode: HttpStatus.NOT_FOUND }),
    )
    publicId: string,
  ) {
    return this.userService.getUserByPublicId(publicId, userId);
  }

}