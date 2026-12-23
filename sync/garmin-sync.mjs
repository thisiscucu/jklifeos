// Garmin Connect Personal API -> Firestore (users/{uid}/runs)
// 필요 환경변수(GitHub Secrets): GARMIN_API_KEY, FIREBASE_SERVICE_ACCOUNT, FIREBASE_UID
import admin from 'firebase-admin';

const FLOOR = process.env.SYNC_FROM || '2026-01-01';   // 이 날짜 이전 기록은 가져오지 않음
const HOST = 'https://personal.connectapi.garmin.com';
const need = k => { const v = process.env[k]; if (!v) { console.error('환경변수 누락: ' + k); process.exit(1); } return v; };
const API_KEY = need('GARMIN_API_KEY'), UID = need('FIREBASE_UID');

admin.initializeApp({ credential: admin.credential.cert(JSON.parse(need('FIREBASE_SERVICE_ACCOUNT'))) });
const db = admin.firestore();
const base = db.collection('users').doc(UID);

const pad = n => String(n).padStart(2, '0');
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function getToken() {
  const r = await fetch(HOST + '/personalapitoken-service/personal-api/personal-api-key/token', {
    method: 'POST', headers: { Authorization: 'ApiKey ' + API_KEY }
  });
  const t = (await r.text()).trim();
  if (!r.ok) { console.error('토큰 발급 실패 ' + r.status + ' (키가 만료/삭제됐는지 확인하세요)'); process.exit(1); }
  if (t.startsWith('{')) { const j = JSON.parse(t); return j.access_token || j.token || j.accessToken; }
  return t.replace(/^"|"$/g, '');
}

async function listActivities(token, startDate, endDate) {
  const out = [];
  for (let start = 0; start < 5000; start += 100) {
    const u = HOST + '/activitylist-service/activities/search/activities?start=' + start + '&limit=100&startDate=' + startDate + '&endDate=' + endDate;
    const r = await fetch(u, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } });
    if (!r.ok) { console.error('활동 조회 실패 ' + r.status + ' ' + (await r.text()).slice(0, 200)); process.exit(1); }
    const page = await r.json();
    const arr = Array.isArray(page) ? page : (page.activities || page.items || []);
    out.push(...arr);
    if (arr.length < 100) break;
  }
  return out;
}

const isRun = a => {
  const k = String((a.activityType && (a.activityType.typeKey || a.activityType)) || a.activityTypeKey || '').toLowerCase();
  return k.includes('running') || k === 'run';
};

(async () => {
  const token = await getToken();
  const metaRef = base.collection('meta').doc('sync');
  const meta = (await metaRef.get()).data() || {};
  const today = kstToday();
  let from = meta.lastSync ? addDays(meta.lastSync, -3) : FLOOR;   // 늦게 동기화된 기록을 위해 3일 겹쳐서 조회
  if (from < FLOOR) from = FLOOR;
  console.log('조회 구간: ' + from + ' ~ ' + today + (meta.lastSync ? ' (증분)' : ' (최초 전체)'));

  const acts = await listActivities(token, from, addDays(today, 1));
  console.log('가민 활동 ' + acts.length + '건 중 러닝 필터 적용');
  if (acts.length) console.log('응답 필드 예시: ' + Object.keys(acts[0]).slice(0, 25).join(', '));

  let added = 0, skipped = 0, bad = 0;
  for (const a of acts) {
    if (!isRun(a)) { skipped++; continue; }
    const startLocal = a.startTimeLocal || a.startTimeGMT || '';
    const km = (+a.distance || 0) / 1000, sec = Math.round(+a.duration || +a.elapsedDuration || 0);
    const m = String(startLocal).match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
    if (!m || !(km > 0) || !(sec > 0)) { bad++; continue; }
    const date = m[1] + '-' + pad(+m[2]) + '-' + pad(+m[3]);
    if (date < FLOOR) { skipped++; continue; }
    // 앱의 CSV 가져오기와 같은 ID 규칙 → 중복 방지
    const id = 'run_' + String(startLocal).replace(/\D/g, '').slice(0, 14) + '_' + Math.round(km * 100);
    const ref = base.collection('runs').doc(id);
    if ((await ref.get()).exists) continue;
    await ref.set({
      date, km: Math.round(km * 1000) / 1000, sec,
      hr: Math.round(+a.averageHR || +a.averageHeartRate || 0) || '',
      title: String(a.activityName || '').trim(),
      src: 'garmin-api', garminId: String(a.activityId || ''), t: Date.now()
    });
    added++;
  }
  await metaRef.set({ lastSync: today, lastRunAt: new Date().toISOString(), lastAdded: added }, { merge: true });
  console.log('완료: 새로 저장 ' + added + '건, 러닝 아님/범위 밖 ' + skipped + '건, 읽지 못함 ' + bad + '건');
})().catch(e => { console.error(e); process.exit(1); });
