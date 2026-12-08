// 관심/별로에요/메모를 Cloudflare Worker(prefs-api/)에 저장해 여러 기기에서 같이 쓰게 한다.
// jobs.html의 기존 스크립트(preferences, savePreferences, updateCard)를 그대로 두고 그 위에 얹힌다.
// PIN을 넣기 전까지는 지금처럼 이 브라우저에만 저장된다.
(() => {
  // 배포한 Worker 주소로 바꾸세요. 예: https://vicefan-prefs.<계정>.workers.dev
  const API_BASE = "https://vicefan-prefs.YOUR-SUBDOMAIN.workers.dev";
  if (API_BASE.includes("YOUR-SUBDOMAIN")) return; // Worker 배포 전에는 아무것도 하지 않는다.

  const STATE_KEY = "getting-job-preferences"; // jobs.html이 쓰는 키
  const PIN_KEY = "prefs-sync-pin";
  const DIRTY_KEY = "prefs-sync-dirty";        // 서버에 아직 못 올린 변경 {id: 변경 시각}
  const MIGRATED_KEY = "prefs-sync-migrated";  // 이 브라우저의 예전 기록을 한 번 올렸는지

  const read = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  };
  const write = (key, value) => {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 저장 공간 문제는 무시 */ }
  };

  // jobs.html 스크립트의 최상위 const/function은 다른 스크립트에서도 이름으로 보인다.
  const prefs = typeof preferences === "object" && preferences ? preferences : read(STATE_KEY, {});
  const persist = () => (typeof savePreferences === "function" ? savePreferences() : write(STATE_KEY, prefs));
  const redraw = (id) => {
    if (typeof updateCard === "function") return updateCard(id);
    const state = prefs[id] || {};
    document.querySelectorAll("[data-link]").forEach((button) => {
      if (button.dataset.link === id) button.classList.toggle("active", Boolean(state[button.dataset.action]));
    });
    document.querySelectorAll("[data-note-link]").forEach((note) => {
      if (note.dataset.noteLink === id && document.activeElement !== note) note.value = state.note || "";
    });
  };

  let pin = read(PIN_KEY, "");
  let dirty = read(DIRTY_KEY, {});
  let pushTimer = null;
  let syncing = false;

  // --- 상태 표시 버튼 ---
  const button = document.createElement("button");
  button.type = "button";
  button.style.cssText =
    "margin-top:8px;border:1px solid #d5dbe1;border-radius:999px;padding:5px 12px;" +
    "background:white;color:#39434d;font-size:13px;cursor:pointer;";
  const setStatus = (text, color = "#39434d") => { button.textContent = text; button.style.color = color; };
  (document.querySelector("header") || document.body).appendChild(button);

  button.addEventListener("click", () => {
    if (pin) {
      if (confirm("이 기기에서 동기화를 끌까요? 저장된 기록은 지워지지 않습니다.")) {
        pin = "";
        write(PIN_KEY, "");
        setStatus("☁ 동기화 꺼짐 · PIN 입력");
      }
      return;
    }
    const input = prompt("동기화 PIN 6자리");
    if (input === null) return;
    if (!/^[0-9]{6}$/.test(input.trim())) return setStatus("PIN은 숫자 6자리입니다", "#a33");
    pin = input.trim();
    sync({ fromLogin: true });
  });

  async function api(method, path, body) {
    const response = await fetch(API_BASE + path, {
      method,
      headers: { "x-prefs-pin": pin, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.detail || `서버 응답 ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  const itemFor = (id, updatedAt) => {
    const state = prefs[id] || {};
    return {
      id,
      interest: Boolean(state.interest),
      dislike: Boolean(state.dislike),
      note: state.note || "",
      updated_at: updatedAt,
    };
  };

  async function pushDirty() {
    const entries = Object.entries(dirty);
    if (!entries.length) return;
    await api("POST", "/prefs", { items: entries.map(([id, at]) => itemFor(id, at)) });
    // 올리는 동안 또 바뀐 항목은 남겨 둔다.
    for (const [id, at] of entries) if (dirty[id] === at) delete dirty[id];
    write(DIRTY_KEY, dirty);
  }

  async function sync({ fromLogin = false } = {}) {
    if (!pin || syncing) return;
    syncing = true;
    setStatus("☁ 동기화 중…");
    try {
      if (fromLogin) await api("GET", "/auth");
      write(PIN_KEY, pin);

      // 처음 한 번: 이 브라우저에 있던 기록을 올린다. 시각을 1로 보내서 서버에 이미 있는 값은 덮지 않는다.
      if (!read(MIGRATED_KEY, false)) {
        const items = Object.keys(prefs).map((id) => itemFor(id, 1));
        for (let i = 0; i < items.length; i += 1000) {
          await api("POST", "/prefs", { items: items.slice(i, i + 1000) });
        }
        write(MIGRATED_KEY, true);
      }

      await pushDirty();

      const { prefs: remote } = await api("GET", "/prefs");
      for (const [id, state] of Object.entries(remote)) {
        if (dirty[id]) continue; // 방금 바꾼 건 다음 업로드가 우선
        prefs[id] = { interest: state.interest, dislike: state.dislike, note: state.note };
      }
      persist();
      document.querySelectorAll("[data-link]").forEach((el) => redraw(el.dataset.link));

      const time = new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
      setStatus(`☁ 동기화됨 ${time}`, "#2456c4");
    } catch (error) {
      if (error.status === 401) {
        pin = "";
        write(PIN_KEY, "");
        setStatus("PIN이 맞지 않습니다 · 다시 입력", "#a33");
      } else if (error.status === 429) {
        if (fromLogin) pin = read(PIN_KEY, "");
        setStatus(error.message, "#a33");
      } else {
        if (fromLogin) pin = read(PIN_KEY, "");
        setStatus(`☁ 동기화 실패 · ${navigator.onLine ? error.message : "오프라인"}`, "#a33");
      }
    } finally {
      syncing = false;
    }
  }

  function markChanged(id, delay) {
    dirty[id] = Date.now();
    write(DIRTY_KEY, dirty);
    if (!pin) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(async () => {
      try {
        await pushDirty();
        const time = new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
        setStatus(`☁ 저장됨 ${time}`, "#2456c4");
      } catch (error) {
        setStatus(`☁ 저장 실패 · 다시 연결되면 올립니다`, "#a33");
      }
    }, delay);
  }

  // jobs.html의 버튼/메모 핸들러가 먼저 preferences를 바꾼 뒤 여기서 업로드한다.
  document.addEventListener("click", (event) => {
    const target = event.target.closest("[data-link][data-action]");
    if (target) markChanged(target.dataset.link, 300);
  });
  document.addEventListener("input", (event) => {
    const target = event.target.closest("[data-note-link]");
    if (target) markChanged(target.dataset.noteLink, 800);
  });

  // 다른 기기에서 바꾼 내용을 탭으로 돌아올 때 다시 불러온다.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") sync();
  });
  window.addEventListener("online", () => sync());

  if (pin) sync();
  else setStatus("☁ 동기화 꺼짐 · PIN 입력");
})();
