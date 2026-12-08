# prefs-api

jobs.html의 `관심` / `별로에요` / `메모`를 Cloudflare D1에 저장해서 여러 기기에서 같이 쓰기 위한 Worker입니다.
모든 요청은 `x-prefs-pin` 헤더의 6자리 PIN으로 인증하고, 틀린 PIN은 diy-ubi와 같은 정책으로 잠급니다.

## 배포 (처음 한 번)

Cloudflare 계정과 Node.js가 필요합니다. 이 폴더에서:

```bash
npx wrangler login
npx wrangler d1 create vicefan-prefs
#   → 출력된 database_id를 wrangler.toml에 붙여넣기
npx wrangler d1 execute vicefan-prefs --remote --file=schema.sql
npx wrangler secret put PREFS_PIN        # 6자리 숫자 입력
npx wrangler deploy
#   → https://vicefan-prefs.<계정>.workers.dev 주소가 나옴
```

마지막에 나온 주소를 저장소 루트의 `prefs-sync.js` 맨 위 `API_BASE`에 넣고 push하면 끝입니다.

## 사용

jobs.html 머리말의 `☁ 동기화 꺼짐 · PIN 입력` 버튼을 누르고 PIN을 넣으면, 그 브라우저에 있던 기록이 서버로 올라가고
이후 변경은 자동으로 저장됩니다. 다른 기기에서도 PIN만 넣으면 같은 기록이 보입니다.
버튼을 다시 누르면 그 기기에서만 동기화가 꺼집니다(서버 기록은 그대로).

## API

| 요청 | 설명 |
| --- | --- |
| `GET /auth` | PIN 확인 |
| `GET /prefs` | 전체 기록 `{prefs: {job_id: {interest, dislike, note, updated_at}}}` |
| `POST /prefs` | `{items: [{id, interest, dislike, note, updated_at}]}` 저장. 같은 공고는 `updated_at`이 더 크거나 같을 때만 덮어씀 |

`job_id`는 jobs.html 카드의 `data-link` 값(공고 링크)입니다.
