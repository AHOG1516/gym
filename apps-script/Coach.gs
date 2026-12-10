/**
 * AI 코치 — 운동 기록을 읽고 피드백을 남깁니다. (Claude 구독 없이 무료로 동작)
 *
 * 하는 일
 *  - 운동한 날 밤 10시에 그날 기록을 보고 피드백 (일요일엔 한 주 총평)
 *  - 운동별 피드백은 exercises 탭의 꿀팁 칸에 "피드백: …" 줄로 적힘 → 앱 운동 카드의 "🗣️ 코치 피드백"에 보임
 *  - 총평은 coach 탭에 쌓이고, 앱 "성장" 탭 맨 위와 내 메일(Gmail)로도 옴
 *
 * AI는 Google Gemini API 무료 등급을 씁니다. 키가 없거나 AI가 실패하면
 * 규칙(이중 점진 과부하)으로 계산한 기본 피드백을 대신 남깁니다.
 *
 * 설정 (한 번만)
 *  1. https://aistudio.google.com/apikey 에서 API 키 만들기 (결제 정보 넣지 않기 = 무료 등급)
 *  2. Apps Script ⚙️ 프로젝트 설정 → 스크립트 속성 → GEMINI_KEY 에 키 붙여넣기
 *  3. 함수 선택 칸에서 setupCoach 를 고르고 ▶ 실행 (권한 승인)
 *  4. 배포 관리 → 편집 → 새 버전 (앱의 "지금 피드백 받기" 버튼용)
 *
 * 스크립트 속성 (선택)
 *  GEMINI_MODEL  모델 이름을 직접 정할 때 (기본: gemini-flash-latest → 실패 시 gemini-flash-lite-latest)
 */

var COACH = {
  name: 'coach',
  head: ['date', 'type', 'source', 'headline', 'text', 'json', 'createdAt'],
  text: [1, 2, 3, 4, 5, 6, 7]
};
var COACH_MODELS = ['gemini-flash-latest', 'gemini-flash-lite-latest'];
var COACH_TZ = 'Asia/Seoul';
var COACH_DEFAULT_PROFILE =
  '남성, 키 약 174cm, 체중 65.4kg, 골격근량 33.4kg, 체지방률 10.7% (2026-12-08 인바디). ' +
  '목표: 체중보다 근육 증가(린벌크). 운동 입문자, 머신 위주 헬스장. 단백질 하루 최소 105g, 쉐이크로 보충 중. ' +
  '전신 A/B 번갈아 주 3회. 무게를 권한보다 빨리 올리는 경향이 있으니 다음 무게는 숫자로 분명히. ' +
  '세트 방식: 모든 세트를 1~2개 남기고 끝내고, 모든 세트가 목표 범위 위쪽을 채우면 다음 운동 날 한 칸 올림.';
// 자동 피드백 줄 표시. 이 표시가 없는 "피드백:" 줄(사람이 쓴 지시)은 지우지 않는다.
var COACH_AUTO = /^피드백\s*[:：]\s*🤖/;
var COACH_PAIN = /통증|아프|아팠|아픔|찌릿|저림|저리|걸림|당김|당겨|뭉침|힘줄|쑤시|시큰|붓/;

/* ---------- 설치 ---------- */

// 처음 한 번 실행: coach 탭 만들기 + 매일 밤 10시 자동 실행 등록 + 시험 실행
function setupCoach() {
  ensureSheets_();
  sheet_(COACH);
  coachConfigRow_('coachProfile', COACH_DEFAULT_PROFILE, 'AI 코치가 참고할 내 정보 (인바디가 바뀌면 고쳐 주세요)');
  coachConfigRow_('coachEmail', 'TRUE', '피드백을 메일로도 받기 (FALSE면 끔)');

  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'coachDaily') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('coachDaily').timeBased().everyDays(1).atHour(22).inTimezone(COACH_TZ).create();

  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_KEY');
  Logger.log(key ? 'GEMINI_KEY 확인됨' : '⚠️ GEMINI_KEY가 없어요. 규칙 기반 피드백만 나갑니다.');
  var r = coachRun_('manual');
  Logger.log('시험 실행 결과 (' + r.source + '): ' + r.headline);
  Logger.log('준비 완료! 매일 밤 10시에 운동한 날이면 피드백이 옵니다.');
}

// 손으로 바로 한 번 돌려 보고 싶을 때
function coachNow() {
  var r = coachRun_('manual');
  Logger.log(r.source + ' · ' + r.headline + '\n\n' + r.text);
}

// 매일 밤 자동 실행: 오늘 운동했으면 그날 피드백, 일요일이면 주간 총평
function coachDaily() {
  var today = Utilities.formatDate(new Date(), COACH_TZ, 'yyyy-MM-dd');
  var dow = Utilities.formatDate(new Date(), COACH_TZ, 'u'); // 1=월 … 7=일
  var worked = listSessions_().some(function (s) { return s.date === today && coachDidWork_(s); });
  if (worked) coachRun_('session');
  else if (dow === '7') coachRun_('weekly');
}

/* ---------- 앱에서 부르는 부분 (Code.gs 의 handle_/list_ 에서 사용) ---------- */

function coachAction_() {
  var last = coachLatest_();
  if (last && Date.now() - new Date(last.createdAt).getTime() < 3 * 60 * 1000) {
    return { ok: true, coach: last, cached: true }; // 3분 안에 또 누르면 방금 결과를 돌려줌
  }
  coachRun_('manual');
  return { ok: true, coach: coachLatest_() };
}

function coachLatest_() {
  var rows = rows_(COACH);
  if (!rows.length) return null;
  var r = rows[rows.length - 1];
  var j = {};
  try { j = JSON.parse(String(r[5] || '{}')) || {}; } catch (e) { j = {}; }
  return {
    date: dateStr_(r[0]), type: str_(r[1]), source: str_(r[2]), headline: unguard_(r[3]),
    summary: j.summary || '', good: j.good || [], fix: j.fix || [], nextTime: j.nextTime || [],
    routineChange: j.routineChange || '', createdAt: iso_(r[6])
  };
}

/* ---------- 본체 ---------- */

function coachRun_(type) {
  var data = coachData_();
  var res = null;
  var source = 'rules';
  var key = PropertiesService.getScriptProperties().getProperty('GEMINI_KEY');
  if (key && data.sessions.length) {
    try {
      res = coachAsk_(key, type, data);
      source = res._model;
    } catch (e) {
      Logger.log('AI 실패 → 규칙 피드백으로 대신: ' + e.message);
    }
  }
  if (!res) res = coachRules_(data);
  res = coachClean_(res, data);

  var today = Utilities.formatDate(new Date(), COACH_TZ, 'yyyy-MM-dd');
  var text = coachText_(res);
  withLock_(function () {
    var sh = sheet_(COACH);
    var r = sh.getLastRow() + 1;
    ensureRows_(sh, r);
    sh.getRange(r, 1, 1, COACH.head.length).setNumberFormat('@').setValues([[
      today, type, source, guard_(res.headline), guard_(text), JSON.stringify(res), new Date().toISOString()
    ]]);
    // 규칙 피드백은 기구별 무게 칸을 몰라 숫자가 틀릴 수 있어 운동 카드(시트 꿀팁 칸)에는 쓰지 않는다
    if (source !== 'rules') coachWriteExercises_(res.exercises, today);
  });

  if (truthy_(data.config.coachEmail == null ? 'TRUE' : data.config.coachEmail)) {
    try {
      var title = type === 'weekly' ? '주간 총평' : (type === 'session' ? '오늘 운동 피드백' : '코치 피드백');
      MailApp.sendEmail(Session.getEffectiveUser().getEmail(), '💪 ' + title + ': ' + res.headline, text);
    } catch (e) {
      Logger.log('메일 보내기 실패: ' + e.message);
    }
  }
  return { source: source, headline: res.headline, text: text };
}

/* ---------- 데이터 모으기 ---------- */

function coachData_() {
  var routines = readRoutines_().routines || {};
  var exMap = {};
  Object.keys(routines).forEach(function (k) {
    if (routines[k].archived) return;
    routines[k].ex.forEach(function (x) { exMap[x.id] = { routine: k, x: x }; });
  });
  var all = listSessions_().filter(coachDidWork_).sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  var cut = Utilities.formatDate(new Date(Date.now() - 56 * 864e5), COACH_TZ, 'yyyy-MM-dd');
  var recent = all.filter(function (s) { return s.date >= cut; }).slice(-24);
  // exercises 탭 꿀팁 칸에서 사람이 쓴 "피드백:" 줄(자동 줄 제외) → AI가 지켜야 할 지시
  var manual = {};
  rows_(DEFS.exercises).forEach(function (r) {
    var id = str_(r[1]);
    var fb = lines_(r[12]).filter(function (l) { return /^피드백\s*[:：]/.test(l) && !COACH_AUTO.test(l); });
    if (id && fb.length) manual[id] = (manual[id] || []).concat(fb);
  });
  return {
    manual: manual,
    routines: routines,
    exMap: exMap,
    sessions: recent,
    allCount: all.length,
    firstDate: all.length ? all[0].date : '',
    body: readBody_(),
    notes: readNotes_(),
    config: readConfig_()
  };
}

function coachDidWork_(s) {
  return Object.keys(s.ex || {}).some(function (k) {
    return ((s.ex[k] || {}).reps || []).some(function (r) { return r !== '' && r != null; });
  });
}

function coachSets_(e) {
  var out = [];
  (e.reps || []).forEach(function (r, i) {
    if (r === '' || r == null) return;
    var w = e.ws && e.ws[i] !== '' && e.ws[i] != null ? e.ws[i] : e.w;
    var f = (e.fs && e.fs[i]) || e.f || '';
    out.push({ w: w === '' || w == null ? null : Number(w), r: Number(r), f: { easy: '쉬움', ok: '적당', hard: '힘듦' }[f] || '' });
  });
  return out;
}

function coachW_(w) {
  return w == null || isNaN(w) ? '?' : (w === 0 ? '기구만' : w + 'kg');
}

// AI에게 보낼 기록 요약 (짧은 글)
function coachDigest_(data) {
  var lines = [];
  lines.push('## 프로그램');
  Object.keys(data.routines).forEach(function (k) {
    var R = data.routines[k];
    if (R.archived) return;
    lines.push('루틴 ' + k + ' (' + (R.title || k) + '):');
    R.ex.forEach(function (x) {
      lines.push('- id=' + x.id + ' ' + x.name + ' [' + x.part + '] 목표 ' + x.sets + '세트×' + x.lo +
        (x.hi !== x.lo ? '~' + x.hi : '') + '회, 증량 단위 ' + x.step + 'kg, 휴식 ' + x.rest + '초' +
        (data.notes[x.id] ? ', 내 메모: ' + data.notes[x.id] : ''));
      (data.manual[x.id] || []).forEach(function (l) { lines.push('    이전 코치 지시: ' + l.replace(/^피드백\s*[:：]\s*/, '')); });
    });
  });
  lines.push('');
  lines.push('## 설정');
  lines.push('주간 목표 ' + (data.config.weeklyGoal || 3) + '회, 프로그램 시작일 ' + (data.config.programStart || data.firstDate || '없음') +
    ', 지금까지 운동한 날 ' + data.allCount + '일, 오늘 ' + Utilities.formatDate(new Date(), COACH_TZ, 'yyyy-MM-dd (E)'));
  lines.push('');
  lines.push('## 최근 8주 기록 (날짜 순, 세트마다 무게×횟수)');
  data.sessions.forEach(function (s) {
    lines.push(s.date + ' 루틴 ' + s.routine + (s.memo ? ' · 메모: ' + s.memo : ''));
    Object.keys(s.ex || {}).forEach(function (id) {
      var e = s.ex[id] || {};
      if (e.skip) { lines.push('  - ' + (e.name || id) + ': 건너뜀'); return; }
      var sets = coachSets_(e);
      if (!sets.length) return;
      var name = (data.exMap[id] && data.exMap[id].x.name) || e.name || id;
      lines.push('  - ' + id + ' ' + name + (e.sub ? ' (대체 운동)' : '') + ': ' +
        sets.map(function (t) { return coachW_(t.w) + '×' + t.r + (t.f ? '(' + t.f + ')' : ''); }).join(', ') +
        (e.m ? ' · 운동 메모: ' + String(e.m).replace(/\s*\n+\s*/g, ' ') : ''));
    });
  });
  var bd = Object.keys(data.body).sort().slice(-10);
  if (bd.length) {
    lines.push('');
    lines.push('## 체중');
    lines.push(bd.map(function (d) { return d + ' ' + data.body[d] + 'kg'; }).join(', '));
  }
  return lines.join('\n');
}

/* ---------- Gemini 호출 ---------- */

function coachAsk_(key, type, data) {
  var profile = data.config.coachProfile || COACH_DEFAULT_PROFILE;
  var focus = type === 'weekly' ? '이번 주(월~일) 전체를 돌아보는 주간 총평' :
    (type === 'session' ? '오늘 한 운동에 대한 피드백 (지난 기록과 비교)' : '가장 최근 운동을 중심으로 한 피드백');
  var system = [
    '너는 한국어로 말하는 퍼스널 트레이너다. 회원의 운동 기록을 보고 짧고 구체적인 피드백을 준다.',
    '회원 정보: ' + profile,
    '규칙(이중 점진 과부하): 모든 세트가 목표 횟수 상한에 닿으면 다음엔 증량 단위만큼 올린다. 첫 세트가 하한보다 2회 넘게 모자라면 한 단계 내린다. 그 외엔 같은 무게로 횟수를 늘린다.',
    '기록에 없는 일을 지어내지 마라. 숫자는 기록에 있는 것만 쓴다. 비개발자도 이해할 쉬운 말, 존댓말(~요)로 쓴다.',
    '통증·당김·뭉침·저림 같은 메모가 있으면 그 운동은 무게를 올리라고 하지 말고 쉬거나 병원 확인을 권한다. 직접 진단하지 않는다.',
    '"이전 코치 지시"(쉼, 몇 kg 금지, 병원 권함 등)는 기록으로 분명히 좋아졌다는 근거가 없으면 그대로 지킨다.',
    '세트 옆 괄호(쉬움/적당/힘듦)는 회원이 느낀 난이도다.',
    '출력은 JSON 하나만. 형식:',
    '{"headline":"20자 안팎 한 줄 요약","summary":"2~4문장 총평","good":["잘한 점, 최대 3개"],"fix":["고칠 점, 최대 3개"],' +
    '"nextTime":["다음 운동 때 할 일, 운동 이름과 무게를 구체적으로, 최대 5개"],' +
    '"exercises":[{"id":"프로그램 목록의 id 그대로","feedback":"그 운동에 대한 1~2문장. 다음번 무게 제안 포함",' +
    '"nextWeight":"다음 운동 때 쓸 무게(kg) 숫자. 앱이 이 무게를 미리 채운다. 기록에 실제로 쓴 무게이거나 거기에 증량 단위를 더한 값만. 쉬어야 하면 null"}],' +
    '"routineChange":"루틴을 바꿀 때가 됐거나 종목 교체가 필요하면 한두 문장, 아니면 빈 문자열"}',
    'exercises 에는 최근에 기록이 있는 운동만 넣는다.'
  ].join('\n');
  var user = '이번에 원하는 것: ' + focus + '\n\n' + coachDigest_(data);

  var props = PropertiesService.getScriptProperties();
  var models = props.getProperty('GEMINI_MODEL') ? [props.getProperty('GEMINI_MODEL')] : COACH_MODELS;
  var lastErr = null;
  for (var i = 0; i < models.length; i++) {
    try {
      var out = coachCall_(key, models[i], system, user);
      out._model = models[i];
      return out;
    } catch (e) {
      lastErr = e;
      Logger.log(models[i] + ' 실패: ' + e.message);
    }
  }
  throw lastErr || new Error('no model');
}

function coachCall_(key, model, system, user) {
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  var resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': key },
    muteHttpExceptions: true,
    payload: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { responseMimeType: 'application/json' }
    })
  });
  var code = resp.getResponseCode();
  var body = resp.getContentText();
  if (code !== 200) throw new Error('HTTP ' + code + ' ' + body.slice(0, 300));
  var j = JSON.parse(body);
  var parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
  var txt = parts.filter(function (p) { return p.text && !p.thought; }).map(function (p) { return p.text; }).join('');
  if (!txt) throw new Error('빈 응답');
  txt = txt.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  return JSON.parse(txt);
}

/* ---------- AI 없이 규칙으로 만드는 피드백 ---------- */

function coachRules_(data) {
  var goal = parseInt(data.config.weeklyGoal, 10) || 3;
  var now = new Date();
  var dow = parseInt(Utilities.formatDate(now, COACH_TZ, 'u'), 10);
  var mon = Utilities.formatDate(new Date(now.getTime() - (dow - 1) * 864e5), COACH_TZ, 'yyyy-MM-dd');
  var weekN = data.sessions.filter(function (s) { return s.date >= mon; }).length;

  var good = [], fix = [], next = [], exFb = [];
  if (!data.sessions.length) {
    return { headline: '아직 기록이 없어요', summary: '운동을 기록하면 다음 날부터 피드백을 드릴게요.', good: [], fix: [], nextTime: [], exercises: [], routineChange: '' };
  }
  Object.keys(data.exMap).forEach(function (id) {
    var x = data.exMap[id].x;
    var hist = data.sessions.filter(function (s) { return s.ex && s.ex[id] && coachSets_(s.ex[id]).length; });
    if (!hist.length) return;
    var sets = coachSets_(hist[hist.length - 1].ex[id]);
    // 첫 세트가 몸풀기일 수 있어 가장 무거운 세트 무게를 씀
    var w = sets.reduce(function (m, t) { return t.w != null && !isNaN(t.w) && (m == null || t.w > m) ? t.w : m; }, null);
    var allHi = sets.length >= x.sets && sets.every(function (t) { return t.r >= x.hi; });
    var low = sets[0].r < x.lo - 2;
    var msg;
    var lastM = String(hist[hist.length - 1].ex[id].m || '');
    var caution = COACH_PAIN.test(lastM) ||
      (data.manual[id] || []).some(function (l) { return /쉼|쉬기|쉬어|병원|진료|금지/.test(l); });
    if (caution) {
      msg = '메모나 이전 지시에 몸 신호가 있어 무게는 올리지 않아요. ' + coachW_(w) + ' 이하로, 느낌이 오면 그 세트에서 끝내요. 계속되면 병원 확인을 권해요.';
      fix.push(x.name + ' 몸 신호 확인');
      next.push(x.name + ' ' + coachW_(w) + ' 이하 · 신호 오면 중단');
      exFb.push({ id: id, feedback: msg });
      return;
    } else if (allHi) {
      msg = '모든 세트 목표 달성! 다음엔 ' + coachW_(w) + '에서 한 칸 올려 보세요.';
      good.push(x.name + ' 목표 달성');
      next.push(x.name + ' ' + coachW_(w) + '에서 한 칸 ↑');
    } else if (low) {
      msg = '첫 세트가 ' + sets[0].r + '회로 목표보다 많이 모자라요. ' + coachW_(w) + '에서 한 칸 내려 자세를 잡아요.';
      fix.push(x.name + ' 무게가 무거워요');
      next.push(x.name + ' ' + coachW_(w) + '에서 한 칸 ↓');
    } else {
      msg = '같은 무게(' + coachW_(w) + ')로 모든 세트 ' + x.hi + '회를 채우는 게 다음 목표예요.';
      next.push(x.name + ' ' + coachW_(w) + ' 유지');
    }
    // 같은 무게로 3번 넘게 못 올렸으면 정체
    var ws = hist.slice(-3).map(function (s) { return coachSets_(s.ex[id])[0].w; });
    if (ws.length === 3 && ws[0] === ws[1] && ws[1] === ws[2] && !allHi) {
      msg += ' 3번째 같은 무게예요. 잠·식사량을 먼저 챙기고, 그래도 안 되면 한 단계 내려 다시 쌓아요.';
      fix.push(x.name + ' 정체');
    }
    exFb.push({ id: id, feedback: msg });
  });
  if (weekN >= goal) good.unshift('이번 주 ' + weekN + '회로 목표 달성');
  else fix.unshift('이번 주 ' + weekN + '/' + goal + '회');
  return {
    headline: '이번 주 ' + weekN + '/' + goal + '회 · 다음 무게 정리',
    summary: 'AI가 응답하지 않아 규칙(모든 세트 목표 달성 → 한 칸 증량)으로 계산한 간단한 피드백이에요. 운동 카드의 코치 피드백은 바꾸지 않았어요.',
    good: good.slice(0, 3), fix: fix.slice(0, 3), nextTime: next.slice(0, 6), exercises: exFb, routineChange: ''
  };
}

/* ---------- 결과 다듬기·저장 ---------- */

function coachClean_(r, data) {
  function arr(a, n) { return (Array.isArray(a) ? a : []).map(function (s) { return String(s).trim(); }).filter(String).slice(0, n); }
  var ex = (Array.isArray(r.exercises) ? r.exercises : []).filter(function (e) {
    return e && data.exMap[e.id] && String(e.feedback || '').trim();
  }).map(function (e) { return { id: e.id, feedback: String(e.feedback).trim().replace(/\s*\n+\s*/g, ' ') }; });
  return {
    headline: String(r.headline || '코치 피드백').trim().slice(0, 60),
    summary: String(r.summary || '').trim(),
    good: arr(r.good, 3), fix: arr(r.fix, 3), nextTime: arr(r.nextTime, 6),
    exercises: ex, routineChange: String(r.routineChange || '').trim()
  };
}

function coachText_(r) {
  var t = [r.headline, '', r.summary];
  if (r.good.length) t.push('', '👍 잘한 점', '- ' + r.good.join('\n- '));
  if (r.fix.length) t.push('', '🔧 고칠 점', '- ' + r.fix.join('\n- '));
  if (r.nextTime.length) t.push('', '➡️ 다음 운동 때', '- ' + r.nextTime.join('\n- '));
  if (r.routineChange) t.push('', '🔄 루틴', r.routineChange);
  if (r.exercises.length) t.push('', '운동별 피드백은 앱의 각 운동 카드 "🗣️ 코치 피드백"에서 볼 수 있어요.');
  return t.join('\n').trim();
}

// exercises 탭 꿀팁 칸의 "피드백:" 줄을 새 내용으로 바꿈
function coachWriteExercises_(list, today) {
  if (!list.length) return;
  var map = {};
  list.forEach(function (e) { if (e && e.feedback) map[e.id] = e; });
  var sh = sheet_(DEFS.exercises);
  var last = sh.getLastRow();
  if (last < 2) return;
  var vals = sh.getRange(2, 1, last - 1, 15).getValues();
  var stamp = today.slice(5).replace('-', '/');
  vals.forEach(function (row, i) {
    var e = map[str_(row[1])];
    if (!e) return;
    // 지난 자동 줄만 바꾸고, 사람이 쓴 "피드백:" 줄과 세팅·꿀팁·주의 줄은 그대로 둔다
    var kept = lines_(row[12]).filter(function (l) { return !COACH_AUTO.test(l); });
    kept.push('피드백: 🤖(' + stamp + ') ' + e.feedback);
    sh.getRange(i + 2, 13).setNumberFormat('@').setValue(guard_(kept.join('\n')));
    // 다음 무게: 사람이 오늘(또는 그 뒤 날짜로) 정해 둔 값은 건드리지 않는다
    var w = num_(e.nextWeight);
    if (w === '' || w < 0) return;
    var prev = isDate_(row[14]) ? dateStr_(row[14]) : str_(row[14]);
    if (prev && !/^🤖/.test(prev) && prev >= today) return;
    sh.getRange(i + 2, 14, 1, 2).setNumberFormat('@').setValues([[String(w), '🤖' + today]]);
  });
}

function coachConfigRow_(key, value, desc) {
  var sh = sheet_(DEFS.config);
  if (findRow_(sh, key)) return;
  var r = sh.getLastRow() + 1;
  ensureRows_(sh, r);
  sh.getRange(r, 1, 1, 3).setNumberFormat('@').setValues([[key, value, desc]]);
}
