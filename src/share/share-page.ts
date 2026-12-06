import { ConfigService } from '@nestjs/config';

// 공유 링크로 여는 웹페이지(피드 · 프로필)의 미리보기 정보
export type SharePageMeta = {
  title: string;
  description: string;
  imageUrl: string | null;
  siteName: string;
};

const escapeHtml = (value: string) => {
  const characters: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;',
  };

  return value.replace(/[&<>"']/g, (character) => characters[character]);
};

/*
 * 공유 웹페이지 HTML. 메신저 미리보기용 og 태그를 두고,
 * 모바일에서 열면 앱 딥링크({APP_SCHEME}://{deepLinkPath})로 넘긴다.
 * deepLinkPath 는 'share?feedId=1' 처럼 스킴 뒤에 붙는 부분이다.
 */
export const createSharePageHtml = (
  configService: ConfigService,
  meta: SharePageMeta,
  deepLinkPath: string,
) => {
  const title = escapeHtml(meta.title);
  const description = escapeHtml(meta.description);
  const siteName = escapeHtml(meta.siteName);
  const imageUrl = meta.imageUrl ? escapeHtml(meta.imageUrl) : null;

  // 앱 미설치 시 스토어 링크는 출시 전까지 비어있을 수 있으므로,
  // 값이 없으면 딥링크 실패 후에도 이 웹페이지에 그대로 머무른다.
  const appScheme = configService.get<string>('APP_SCHEME') ?? 'mongle';
  const iosStoreUrl = configService.get<string>('IOS_APP_STORE_URL') ?? '';
  const androidStoreUrl =
    configService.get<string>('ANDROID_PLAY_STORE_URL') ?? '';
  const deepLink = `${appScheme}://${deepLinkPath}`;

  return `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta property="og:type" content="website">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:site_name" content="${siteName}">
${imageUrl ? `<meta property="og:image" content="${imageUrl}">` : ''}
<title>${title}</title>
</head>
<body>
<main id="fallback" hidden>
<h1>${title}</h1>
<p>${description}</p>
</main>
<script>
(function () {
  var deepLink = ${JSON.stringify(deepLink)};
  var iosStoreUrl = ${JSON.stringify(iosStoreUrl)};
  var androidStoreUrl = ${JSON.stringify(androidStoreUrl)};

  var userAgent = navigator.userAgent;
  var isAndroid = /Android/i.test(userAgent);
  var isIOS = /iPhone|iPad|iPod/i.test(userAgent);
  var isKakaoTalk = /KAKAOTALK/i.test(userAgent);

  // 화면 내용은 앱으로 못 넘어갔을 때(PC, 미설치인데 스토어 주소 없음)만 보여준다.
  var showFallback = function () {
    document.getElementById('fallback').hidden = false;
  };

  if (!isAndroid && !isIOS) {
    showFallback();
    return;
  }

  var storeUrl = isAndroid ? androidStoreUrl : iosStoreUrl;
  var appOpened = false;

  var fallbackTimer = setTimeout(function () {
    if (appOpened) return;

    if (storeUrl) {
      window.location.href = storeUrl;
      return;
    }

    showFallback();
  }, 1500);

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      appOpened = true;
      clearTimeout(fallbackTimer);
      return;
    }

    // 앱이 열렸다가 카카오톡으로 돌아오면 남아 있는 카카오 인앱 브라우저를 닫는다.
    if (appOpened && isKakaoTalk) {
      window.location.href = 'kakaotalk://inappbrowser/close';
    }
  });

  window.location.href = deepLink;
})();
</script>
</body>
</html>`;
};
