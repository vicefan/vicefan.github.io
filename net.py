"""모든 크롤러가 같이 쓰는 HTTP 세션 (재시도 + 넉넉한 타임아웃).

GitHub Actions 러너는 해외 IP라 국내 사이트 연결이 가끔 타임아웃 나므로,
연결 실패·5xx·429는 지수 백오프(2s, 4s, 8s)로 최대 3번 다시 시도한다.
"""

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

from config import HEADERS

CONNECT_TIMEOUT = 30  # 초. 연결 수립까지 기다리는 시간
READ_TIMEOUT = 30  # 초. 연결 후 응답을 기다리는 시간


def _build_session() -> requests.Session:
    retry = Retry(
        total=3,
        connect=3,
        read=2,
        status=3,
        backoff_factor=2,
        status_forcelist=(429, 500, 502, 503, 504),
        allowed_methods=frozenset({"GET"}),
        raise_on_status=False,
    )
    adapter = HTTPAdapter(max_retries=retry)
    session = requests.Session()
    session.headers.update(HEADERS)
    session.mount("https://", adapter)
    session.mount("http://", adapter)
    return session


SESSION = _build_session()


def fetch(url: str) -> requests.Response:
    response = SESSION.get(url, timeout=(CONNECT_TIMEOUT, READ_TIMEOUT))
    response.raise_for_status()
    return response
