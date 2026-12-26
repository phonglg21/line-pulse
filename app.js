/* ============================================================
   LINE PULSE — app.js
   Toàn bộ logic mô phỏng & giao diện, chạy hoàn toàn phía client.
   Không cần server / backend — mở index.html là dùng được, hoặc
   deploy như một static site (Nginx, S3, GitHub Pages, v.v.)
   ============================================================ */

(function(){
"use strict";

const STORAGE_KEY = "linePulse.v1";

/* ---------------------------------------------------------
   1. STATE
   --------------------------------------------------------- */
function defaultConfig(){
  const today = new Date();
  const y = today.getFullYear(), m=String(today.getMonth()+1).padStart(2,"0"), d=String(today.getDate()).padStart(2,"0");
  return {
    capTrim: 23, capChassis: 30, capFinal: 15,
    uph: 60, takt: 60,
    lineStartDate: `${y}-${m}-${d}`,
    shiftStart: "08:00", shiftEnd: "17:00",
    breaks: [
      {start:"10:00", end:"10:15"},
      {start:"12:00", end:"13:00"},
      {start:"15:00", end:"15:15"}
    ],

    /*
      GIỜ NGHỈ TĂNG CA — chỉ áp dụng cho những NGÀY CÓ TĂNG CA
      (Working Hours trong KHSX > số giờ làm việc bình thường
      của 1 ca, xem getNormalWorkingHours()). Ngày làm bình
      thường (không tăng ca) sẽ KHÔNG bị trừ khoảng nghỉ này.
      Chỉnh qua console: window.LP.state.config.otBreak = {...}
      rồi window.LP.saveState().
    */
    otBreak: {
      enabled: true,
      start: "17:00",
      end: "17:10"
    },

    holidays: []   // ["YYYY-MM-DD", ...] — ngày không sản xuất
  };
}

const LOT_PALETTE = [
  "#F2B705","#EF8A1E","#E2564F","#D6479B","#9B5DE5",
  "#5E60CE","#5089C2","#48BFE3","#3FB37F","#7FB800",
  "#C9A227","#FF6B6B","#FFA36C","#FFD166","#06D6A0",
  "#118AB2","#EF476F","#8338EC","#3A86FF","#FB5607"
];

let state = {
  config: defaultConfig(),
  lots: [],
  consumedMap: {},
  entryLog: [],

  // ================================
  // TIME ENGINE
  // ================================

  // "realtime" = chạy theo đồng hồ thật
  // "simulation" = chạy theo thời gian mô phỏng
  timeMode: "realtime",

  // Thời gian mô phỏng hiện tại.
  // Trong realtime mode, giá trị này chỉ là snapshot.
  simTime: new Date().toISOString(),

  // Lưu thời điểm lần cuối engine được đồng bộ.
  // Dùng để tương thích dữ liệu cũ và debug.
  lastTimeSync: new Date().toISOString(),

  nextId: 1,
currentTick: 0,

/* Tick cuối cùng đã được xác nhận là lịch sử thực tế */
actualThrough: 0,

lotColors: {},
  lotColorCounter: 0,

  // KHSX theo từng tháng
  // Không chứa LOT, chỉ chứa Working Hours / Planned Qty
  productionPlans: {}
};

/*
  DEBUG: vì toàn bộ app được bọc trong IIFE nên biến "state"
  không có sẵn ở Console (window). Expose ra window để có thể
  gõ: window.LP.state.productionPlans["2026-08"]...
  Object.assign(state, ...) chỉ mutate object này, không tạo
  object mới, nên tham chiếu window.LP.state luôn đồng bộ.
*/
window.LP = window.LP || {};
window.LP.state = state;

/*
  DEBUG: các giá trị dưới đây là biến tạm trong module,
  không nằm trong "state" — cần getter "sống" (đọc lại
  mỗi lần truy cập) vì chúng bị gán lại (=) liên tục,
  không phải mutate tại chỗ như "state".
*/
Object.defineProperty(window.LP, "simulationViewLog", {
  get: () => simulationViewLog
});
Object.defineProperty(window.LP, "simulationViewConsumedMap", {
  get: () => simulationViewConsumedMap
});
Object.defineProperty(window.LP, "activeEntryLog", {
  get: () => getActiveEntryLog()
});
Object.defineProperty(window.LP, "projectedEndOfDay", {
  get: () => projectEndOfDay()
});
window.LP.recompute = () => recompute();
window.LP.renderAll = () => renderAll();
window.LP.saveState = () => saveState();
window.LP.advanceProductionTime = advanceProductionTime;
window.LP.capacity = capacity;

/*
  DEBUG: xem đầy đủ thông tin 1 NGÀY bất kỳ trong KHSX —
  Working Hours/Planned Qty khai báo, giờ bắt đầu/kết thúc ca
  đã TÍNH RA (có cộng nghỉ tăng ca hay không), danh sách break
  áp dụng, và số xe lý thuyết tối đa ngày đó (nếu chạy hết ca).
  Dùng: window.LP.dayWindow("2026-10-04")
*/
window.LP.dayWindow = function(dateStr){

  const date =
    new Date(`${dateStr}T00:00:00`);

  const window_ =
    getDayProductionWindow(date, state.config);

  const takt =
    taktForDate(date);

  const maxTicksIfFullDay =
    window_.workSeconds > 0
      ? Math.min(
          Math.floor(window_.workSeconds / takt),
          plannedQty(date) ?? Infinity
        )
      : 0;

  return {
    workingHoursKHSX: plannedHours(date),
    plannedQtyKHSX: plannedQty(date),
    taktGiay: takt,
    start: window_.start && window_.start.toString(),
    end: window_.end && window_.end.toString(),
    breaksApDung: (window_.breaks || []).map(b => ({
      start: b.start.toString(),
      end: b.end.toString()
    })),
    workSeconds: window_.workSeconds,
    maxXeNeuChayHetCa: maxTicksIfFullDay
  };

};

/*
  DEBUG / SỬA TAY: cắt bớt 1 xe khỏi 1 lot ĐÃ VÀO CHUYỀN HẾT.

  Dùng khi thực tế lot bị cắt giảm 1 xe nhưng app đã lỡ tính
  đủ (originalQty cũ). Hàm này:
    1. Tìm xe có unitIndex LỚN NHẤT của đúng lot đó trong
       state.entryLog (REAL TIME) — coi đây là xe bị cắt.
    2. Xoá xe đó khỏi entryLog.
    3. Dịch tick của MỌI xe sau nó xuống 1, tính lại
       entryTime/exitTime cho đúng tick mới (vì cả dây
       chuyền giờ "sớm lên" 1 nấc).
    4. Giảm consumedMap[lot.id] và lot.originalQty đi 1
       (để lô đó được coi là đã xong đúng số lượng mới).
    5. Gọi recompute() — vì currentTick (tính theo KHSX/giờ,
       không đổi) giờ nhiều hơn entryLog.length đúng 1, app
       sẽ TỰ ĐỘNG sinh thêm đúng 1 xe mới ở cuối, lấy từ lot
       kế tiếp trong hàng đợi — đúng nghĩa "dịch các lot sau
       lên lấp chỗ trống".

  Dùng:  window.LP.cutOneFromLot("MÃ_LOT")
  Xem trước (không sửa gì): window.LP.cutOneFromLot("MÃ_LOT", {dryRun:true})
*/
window.LP.cutOneFromLot = function(code, opts){

  opts = opts || {};

  if(!opts.dryRun && !canModifyQueue()){
    console.error("Chỉ máy chủ (đã đăng nhập) ở chế độ thời gian thực mới được cắt xe.");
    return null;
  }

  // Mã lot ("code") KHÔNG đảm bảo là duy nhất trong state.lots — có thể có
  // 2 lot khác "id" nhưng trùng "code" (ví dụ nhập 2 lần, hoặc 1 lot cũ đã
  // hết originalQty:0 trùng mã với 1 lot mới). Vì vậy KHÔNG được lấy lot
  // đầu tiên khớp theo code — phải xác định lot thật sự dựa trên lotId mà
  // các xe trong entryLog đang tham chiếu tới cho mã này.
  const candidateLots =
    state.lots.filter(l => l.code === code);

  if(!candidateLots.length){
    console.error(`Không tìm thấy lot "${code}" trong state.lots.`);
    return null;
  }

  const entriesForCode =
    state.entryLog.filter(
      e => e && !e.empty && e.code === code
    );

  let lot = null;

  if(entriesForCode.length){
    // Lấy lotId thực sự đang được dùng bởi các xe đã vào chuyền với mã này.
    const realLotId = entriesForCode[0].lotId;
    lot = candidateLots.find(l => l.id === realLotId) || null;

    if(candidateLots.length > 1){
      console.warn(
        `Mã lot "${code}" trùng ở ${candidateLots.length} lot (id: ${candidateLots.map(l=>l.id).join(", ")}). ` +
        `Đã chọn lot id=${realLotId} vì đó là lot thực sự có xe trong entryLog.`
      );
    }
  } else {
    // Chưa có xe nào trong entryLog cho mã này ở bất cứ lot nào — không có
    // cách nào biết lot nào là "đúng", nên nếu chỉ có 1 lot khớp thì dùng
    // luôn, còn nhiều hơn 1 thì báo lỗi rõ ràng thay vì đoán bừa.
    if(candidateLots.length === 1){
      lot = candidateLots[0];
    } else {
      console.error(
        `Mã lot "${code}" trùng ở ${candidateLots.length} lot (id: ${candidateLots.map(l=>l.id).join(", ")}) ` +
        `và chưa lot nào có xe trong entryLog — không thể xác định lot nào là đúng.`
      );
      return null;
    }
  }

  if(!lot){
    console.error(`Không xác định được lot đúng cho mã "${code}" (có xe trong entryLog nhưng lotId không khớp lot nào trong state.lots).`);
    return null;
  }

  const lotEntries =
    state.entryLog.filter(
      e => e && !e.empty && e.lotId === lot.id
    );

  if(!lotEntries.length){
    console.error(`Lot "${code}" (id=${lot.id}) chưa có xe nào trong entryLog (state.entryLog).`);
    return null;
  }

  const toRemove =
    lotEntries.reduce(
      (a,b) => (b.unitIndex > a.unitIndex ? b : a)
    );

  /*
    QUAN TRỌNG: hàm này chỉ được thiết kế để dùng khi lot ĐÃ VÀO
    CHUYỀN HẾT (consumed === originalQty). Nếu lot CHƯA hết mà đã
    cắt, bước recompute() ở cuối sẽ tự "lấp" ngay 1 xe MỚI cho
    CHÍNH lot này (vì nextAvailableLot luôn quét từ đầu hàng đợi
    và lot này vẫn chưa hết), chứ không dịch lên lot kế tiếp như
    mong đợi — gọi lệnh này nhiều lần trên 1 lot chưa hết sẽ làm
    unitIndex của lot đó bị rối tung (đã xảy ra thật với lot 288).
    Vì vậy chặn lại ở đây, trừ khi gọi với {force:true}.
  */
  const consumedNow =
    state.consumedMap[lot.id] || 0;

  if(consumedNow < lot.originalQty && !opts.force){
    console.error(
      `Lot "${code}" (id=${lot.id}) CHƯA vào chuyền hết ` +
      `(đã ${consumedNow}/${lot.originalQty} xe) — hàm này chỉ dùng cho ` +
      `lot đã vào hết 100%, nếu không sẽ làm rối số thứ tự của lot. ` +
      `Nếu chắc chắn vẫn muốn cắt, gọi lại với {force:true}.`
    );
    return null;
  }

  console.log("Xe sẽ bị cắt:", toRemove);

  if(opts.dryRun){
    console.log("(dryRun = true, chưa sửa gì cả)");
    return toRemove;
  }

  const removedTick =
    toRemove.tick;

  const anchor =
    getAnchor(state.config);

  const cap =
    capacity(state.config);

  const kept =
    state.entryLog.filter(e => e !== toRemove);

  const newTotalQty =
    Math.max(0, lot.originalQty - 1);

  const rebuilt =
    kept.map(e => {

      // Các xe còn lại CÙNG lot vừa bị cắt: cập nhật lại totalQty
      // (mẫu số "xe thứ X/Y") cho khớp với originalQty mới, tránh
      // hiển thị sai kiểu "xe thứ 29/30" dù lot chỉ còn 29 xe.
      const fixedTotalQty =
        (e.lotId === lot.id)
          ? newTotalQty
          : e.totalQty;

      if(e.tick <= removedTick){
        return (fixedTotalQty === e.totalQty)
          ? e
          : Object.assign({}, e, {totalQty: fixedTotalQty});
      }

      const newTick =
        e.tick - 1;

      const newEntryTime =
        computeEntryTimeForTick(
          newTick,
          anchor,
          state.config
        );

      const newExitTime =
        computeEntryTimeForTick(
          newTick + cap,
          anchor,
          state.config
        );

      return Object.assign(
        {},
        e,
        {
          tick: newTick,
          totalQty: fixedTotalQty,
          entryTime:
            newEntryTime
              ? newEntryTime.toISOString()
              : e.entryTime,
          exitTime:
            newExitTime
              ? newExitTime.toISOString()
              : e.exitTime
        }
      );

    });

  rebuilt.sort((a,b)=> a.tick - b.tick);

  state.entryLog = rebuilt;
  state.consumedMap[lot.id] =
    Math.max(0, (state.consumedMap[lot.id]||0) - 1);
  lot.originalQty =
    Math.max(0, lot.originalQty - 1);

  console.log(
    `Đã xoá xe tick #${removedTick} (lot ${code}), ` +
    `dịch lại ${kept.length - removedTick} xe phía sau, ` +
    `originalQty lot ${code} giờ còn ${lot.originalQty}.`
  );

  recompute();
  renderAll();
  saveState();

  return {removedTick, lot};

};


let playing = false;
let speed = 60;
let lastFrameTs = null;
let toastTimer = null;

// Lưu state định kỳ trong REAL TIME, không lưu mỗi frame.
let realtimeSaveTimer = null;

// Thời điểm cuối cùng chúng ta gọi recompute/render.
let lastRealtimeRender = 0;

/* ---------------------------------------------------------
   2. PERSISTENCE
   --------------------------------------------------------- */
/* ---------------------------------------------------------
   2. PERSISTENCE — SUPABASE
   --------------------------------------------------------- */

let loadingFromSupabase = false;
let realtimeChannel = null;
let saveInProgress = false;
let savePending = false;
let loadFailed = false;
// Chỉ máy đã đăng nhập tài khoản chủ mới được ghi (server chặn bằng RLS).
let canEdit = false;
const VIEW_MODE_KEY = "linePulse.viewMode";

async function initAuth(){
  try{
    const { data } = await supabaseClient.auth.getSession();
    canEdit = !!(data && data.session);
  }catch(e){
    console.warn("Không kiểm tra được đăng nhập", e);
  }
}

window.LP.login = async (email, password) => {
  const { error } = await supabaseClient.auth.signInWithPassword({email, password});
  if(error){ console.error("Đăng nhập lỗi:", error.message); return; }
  location.reload();
};
// Gõ "admin" trên web = tài khoản Supabase có email dưới đây.
const ADMIN_EMAIL = "admin@linepulse.local";

function ensureLoginUI(){
  const timebar = document.querySelector(".timebar");
  if(!timebar || $("#authBtn")) return;

  const btn = document.createElement("button");
  btn.id = "authBtn";
  btn.className = "btn btn--ghost";
  btn.type = "button";
  btn.textContent = canEdit ? "Đăng xuất (admin)" : "🔒 Đăng nhập";
  timebar.appendChild(btn);

  if(canEdit){
    btn.addEventListener("click", ()=>window.LP.logout());
    return;
  }

  const box = document.createElement("dialog");
  box.innerHTML = `
    <form style="display:flex;flex-direction:column;gap:8px;min-width:220px">
      <b>Đăng nhập quản trị</b>
      <input name="user" placeholder="Tài khoản" autocomplete="username" required>
      <input name="pass" type="password" placeholder="Mật khẩu" autocomplete="current-password" required>
      <div class="auth-error" style="color:#e2564f"></div>
      <button type="submit">Đăng nhập</button>
      <button type="button" class="auth-cancel">Huỷ</button>
    </form>`;
  document.body.appendChild(box);

  btn.addEventListener("click", ()=>box.showModal());
  box.querySelector(".auth-cancel").addEventListener("click", ()=>box.close());
  box.querySelector("form").addEventListener("submit", async e=>{
    e.preventDefault();
    const user = box.querySelector('[name="user"]').value.trim();
    const pass = box.querySelector('[name="pass"]').value;
    const email = user.toLowerCase() === "admin" ? ADMIN_EMAIL : user;
    const { error } = await supabaseClient.auth.signInWithPassword({email, password:pass});
    if(error){
      box.querySelector(".auth-error").textContent = "Đăng nhập không được: " + error.message;
      return;
    }
    location.reload();
  });
}

window.LP.logout = async () => {
  await supabaseClient.auth.signOut();
  location.reload();
};

// Máy chỉ xem: chế độ thời gian là của riêng máy đó.
function rememberViewMode(){
  try{ localStorage.setItem(VIEW_MODE_KEY, state.timeMode); }catch(e){}
}
function canModifyQueue(){
  return canEdit && isRealtimeMode();
}

/*
  Lưu gọn lịch sử lên máy chủ. Trong app vẫn dùng entryLog đầy đủ.
  Xe thường: [giờ vào (ms), thời gian trên chuyền (ms), lotId]
  Ô trống:   [giờ vào (ms)]
  Dòng nào không dựng lại được y hệt thì giữ nguyên.
*/
function unpackEntry(p, i, lotById){
  if(!Array.isArray(p)) return p;
  const [inMs, dur, lotId, unitIndex] = p;
  const entryTime = new Date(inMs).toISOString();
  if(p.length === 1){
    return { tick:i+1, entryTime, exitTime:null, lotId:null, code:null,
      model:null, spec:null, unitIndex:null, totalQty:null, empty:true };
  }
  const lot = lotById.get(lotId) || {};
  return { tick:i+1, entryTime, exitTime:new Date(inMs+dur).toISOString(),
    lotId, code:lot.code, model:lot.model, spec:lot.spec,
    unitIndex, totalQty:lot.originalQty, empty:false };
}

function unpackLog(packed, lots){
  const lotById = new Map(lots.map(l=>[l.id,l]));
  const count = {};
  return packed.map((p,i)=>{
    if(Array.isArray(p) && p.length > 1){
      const n = count[p[2]] = (count[p[2]] || 0) + 1;
      return unpackEntry([p[0],p[1],p[2],n], i, lotById);
    }
    if(p && !Array.isArray(p) && !p.empty) count[p.lotId] = (count[p.lotId] || 0) + 1;
    return unpackEntry(p, i, lotById);
  });
}

function packState(source){
  const lotById = new Map(source.lots.map(l=>[l.id,l]));
  const count = {};
  const same = (a,b) => {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => a[k] === b[k]);
  };
  const packedLog = source.entryLog.map((e,i)=>{
    const inMs = Date.parse(e.entryTime);
    if(!Number.isFinite(inMs)) return e;
    let p;
    let n;
    if(e.empty){
      p = [inMs];
    }else{
      n = count[e.lotId] = (count[e.lotId] || 0) + 1;
      p = [inMs, Date.parse(e.exitTime) - inMs, e.lotId];
      if(!Number.isFinite(p[1])) return e;
    }
    const back = unpackEntry(e.empty ? p : p.concat(n), i, lotById);
    return same(e, back) ? p : e;
  });
  return Object.assign({}, source, { entryLog:[], packedLog });
}

window.LP.storedKB = () => JSON.stringify(packState(state)).length / 1024;

function normalizeState(parsed){
  if(!parsed) return;

  state = Object.assign(state, parsed);

  state.config = Object.assign(
    defaultConfig(),
    parsed.config || {}
  );

  state.lots = Array.isArray(parsed.lots) ? parsed.lots : [];
  state.consumedMap = parsed.consumedMap || {};
  state.entryLog = Array.isArray(parsed.entryLog) ? parsed.entryLog : [];
  if(Array.isArray(parsed.packedLog)){
    state.entryLog = unpackLog(parsed.packedLog, state.lots);
  }
  delete state.packedLog;
  state.dayActuals = parsed.dayActuals || {};
  state.notice = parsed.notice || "";
  state.theme = parsed.theme || "auto";
  state.lotColors = parsed.lotColors || {};
  state.lotColorCounter = Number(parsed.lotColorCounter || 0);
  state.nextId = Number(parsed.nextId || 1);
  state.currentTick = Number(parsed.currentTick || 0);

  /* Tick cuối cùng đã được xác nhận là lịch sử thực tế */
  state.actualThrough = Number(parsed.actualThrough || 0);

  if(!state.simTime){
    state.simTime = new Date().toISOString();
  }
}


/* Lưu state lên Supabase */
async function saveState(){

  console.log(
    "🔥 saveState() ĐƯỢC GỌI",
    new Date().toLocaleTimeString()
  );
  if(!canEdit || loadFailed) return;
  if(loadingFromSupabase) return;
  if(saveInProgress){ savePending = true; return; }

  saveInProgress = true;

  try{
    const { error } = await supabaseClient
      .from("line_state")
      .update({
        state: packState(state),
        updated_at: new Date().toISOString()
      })
      .eq("id", "main");

    if(error){
      console.error("Supabase save error:", error);
      toast("Không thể lưu dữ liệu lên máy chủ.");
    }

  }catch(e){
    console.error("Supabase save exception:", e);
  }finally{
    saveInProgress = false;
    if(savePending){
      savePending = false;
      saveState();
    }
  }
}


/* Đọc state từ Supabase */
async function loadState(){

  loadingFromSupabase = true;

  try{

    const { data, error } = await supabaseClient
      .from("line_state")
      .select("state")
      .eq("id", "main")
      .single();

    if(error){
      console.error("Supabase load error:", error);
      loadFailed = true;

      /* Nếu Supabase lỗi thì tạm dùng localStorage */
      try{
        const raw = localStorage.getItem(STORAGE_KEY);

        if(raw){
          normalizeState(JSON.parse(raw));
          console.warn("Đang dùng dữ liệu localStorage tạm thời.");
        }
      }catch(e){
        console.warn("Không đọc được localStorage", e);
      }

      return;
    }

    if(data && data.state){

      normalizeState(data.state);
if(
  state.timeMode !== "realtime" &&
  state.timeMode !== "simulation"
){
  state.timeMode = "realtime";
}
      /* Đồng thời cập nhật localStorage làm bản dự phòng */
      try{
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify(state)
        );
      }catch(e){}

    }

  }catch(e){
    console.error("Supabase load exception:", e);
    loadFailed = true;

  }finally{
    loadingFromSupabase = false;
  }
}


/* ---------------------------------------------------------
   SUPABASE REALTIME
   --------------------------------------------------------- */

function setupRealtime(){

  if(realtimeChannel){
    supabaseClient.removeChannel(realtimeChannel);
  }

  realtimeChannel = supabaseClient
    .channel("line-pulse-state")

    .on(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: "line_state",
        filter: "id=eq.main"
      },

      async payload => {

        console.log(
          "LINE PULSE — nhận dữ liệu mới từ Supabase"
        );



        // Máy chủ là nơi ghi duy nhất: bỏ qua bản echo cũ của chính mình.
        if(canEdit) return;

        // Bản ghi quá lớn thì Supabase không gửi kèm state: tự tải lại.
        let incoming = payload.new && payload.new.state;
        if(!incoming){
          const { data } = await supabaseClient
            .from("line_state")
            .select("state")
            .eq("id", "main")
            .single();
          incoming = data && data.state;
        }
        if(!incoming) return;

        loadingFromSupabase = true;

        try{

          const localMode = state.timeMode;
          const localSimTime = state.simTime;
          const localLastTimeSync = state.lastTimeSync;

          normalizeState(incoming);
          dayIndexReset();

          state.timeMode = localMode;
          if(localMode === "realtime"){
            state.simTime = new Date().toISOString();
            state.lastTimeSync = state.simTime;
          }else{
            state.simTime = localSimTime;
            state.lastTimeSync = localLastTimeSync;
          }

          recompute();
          renderAll();

        }finally{
          loadingFromSupabase = false;
        }

      }
    )

    .subscribe(status => {

      console.log(
        "Supabase Realtime status:",
        status
      );

    });
}

/* ---------------------------------------------------------
   3. KHSX + SCHEDULE-AWARE TIME ENGINE
   --------------------------------------------------------- */

function dateAtTime(baseDate, hhmm){
  const d = new Date(baseDate);
  const [h,m] = String(hhmm || "00:00").split(":").map(Number);
  d.setHours(h || 0, m || 0, 0, 0);
  return d;
}

function startOfDay(date){
  const d = new Date(date);
  d.setHours(0,0,0,0);
  return d;
}

function addDays(date,n){
  const d = new Date(date);
  d.setDate(d.getDate()+n);
  return d;
}

function sameCalendarDate(a,b){
  return a.getFullYear()===b.getFullYear() &&
         a.getMonth()===b.getMonth() &&
         a.getDate()===b.getDate();
}

function fmtYMD(date){
  const y=date.getFullYear();
  const m=String(date.getMonth()+1).padStart(2,"0");
  const d=String(date.getDate()).padStart(2,"0");
  return `${y}-${m}-${d}`;
}

function monthKey(date){
  const d=new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
}

function escapeHtml(value){
  return String(value ?? "")
    .replace(/&/g,"&amp;")
    .replace(/</g,"&lt;")
    .replace(/>/g,"&gt;")
    .replace(/"/g,"&quot;")
    .replace(/'/g,"&#039;");
}


/* =========================================================
   KHSX
   ========================================================= */

function hasProductionPlanForMonth(date){
  return !!(
    state.productionPlans &&
    state.productionPlans[monthKey(date)]
  );
}

function getPlanDay(date){

  const key = fmtYMD(date);
  const month = monthKey(date);

  const plan =
    state.productionPlans &&
    state.productionPlans[month];

  if(!plan){
    return null;
  }

  /*
    Có ngày trong KHSX:
    trả đúng Working Hours.
    
    0 giờ = ngày nghỉ thật sự.
  */
  if(
    Object.prototype.hasOwnProperty.call(
      plan.days || {},
      key
    )
  ){
    return plan.days[key];
  }

  /*
    Không có dữ liệu ngày:
    không tự biến thành ngày nghỉ.
  */
  return null;
}

function plannedHours(date){

  const day = getPlanDay(date);

  if(!day) return null;

  return Math.max(
    0,
    Number(day.workingHours) || 0
  );
}
function plannedQty(date){

  const day =
    getPlanDay(date);

  if(!day){
    return null;
  }

  // Sản lượng thực tế đã nhập được ưu tiên hơn KHSX.
  const actual = state.dayActuals && state.dayActuals[fmtYMD(date)];
  if(Number.isFinite(actual)) return actual;

  return Math.max(
    0,
    Number(
      day.plannedQty
    ) || 0
  );

}

/*
  TAKT THỰC TẾ CỦA TỪNG NGÀY

  Vì KHSX không có cột UPH riêng, UPH thực tế của
  từng ngày được suy ngược: UPH = Planned Qty / Working Hours.
  Nếu ngày đó không có đủ dữ liệu KHSX (chưa import,
  hoặc plannedQty = 0), dùng takt mặc định trong Cấu hình
  làm phương án dự phòng.
*/
function taktForDate(date){

  const hours =
    plannedHours(date);

  const qty =
    plannedQty(date);

  if(
    hours !== null &&
    qty !== null &&
    hours > 0 &&
    qty > 0
  ){

    // Nhịp xe theo thời gian làm thực tế của ca (ngày 10,5h là 10h20).
    return getDayProductionWindow(date, state.config).workSeconds / qty;

  }

  return state.config.takt;

}

/* =========================================================
   BREAKS
   ========================================================= */

/*
  SỐ GIỜ LÀM VIỆC CỦA 1 NGÀY BÌNH THƯỜNG (KHÔNG TĂNG CA),
  suy từ shiftStart/shiftEnd và 3 khoảng nghỉ cố định trong
  Cấu hình. Dùng để xác định 1 ngày trong KHSX có đang TĂNG CA
  hay không (Working Hours ngày đó > giá trị này), từ đó quyết
  định có cộng thêm khoảng nghỉ tăng ca (config.otBreak) vào
  hay không.
*/
function getNormalWorkingHours(config){

  const ref =
    new Date();

  const start =
    dateAtTime(ref, config.shiftStart);

  const end =
    dateAtTime(ref, config.shiftEnd);

  let ms =
    end.getTime() - start.getTime();

  for(const b of (config.breaks || [])){

    const bs =
      dateAtTime(ref, b.start).getTime();

    const be =
      dateAtTime(ref, b.end).getTime();

    if(be > bs){
      ms -= (be - bs);
    }

  }

  return Math.max(0, ms / 3600000);

}

function getBaseBreaks(date, config){

  const start =
    dateAtTime(date, config.shiftStart);

  const end =
    dateAtTime(date, config.shiftEnd);

  return (config.breaks || [])
    .map(b => ({
      start: dateAtTime(date,b.start),
      end: dateAtTime(date,b.end)
    }))
    .filter(b =>
      b.end > start &&
      b.start < end
    )
    .sort((a,b)=>a.start-b.start);
}


/* =========================================================
   TÍNH GIỜ KẾT THÚC CA THEO SỐ GIỜ LÀM VIỆC THỰC TẾ
   (Working Hours KHÔNG bao gồm giờ nghỉ — nếu trong
   khoảng đang cộng dồn có break thì phải "nhảy qua"
   break đó, cộng thêm đúng phần thời gian nghỉ vào
   giờ kết thúc, để tổng thời gian LÀM VIỆC = hours.)
   ========================================================= */

function computePlannedShiftEnd(start, hours, breaks){

  let remainingMs =
    hours * 3600 * 1000;

  let cursor =
    new Date(start);

  const sorted =
    (breaks || [])
      .slice()
      .sort((a,b)=>a.start-b.start);

  for(const br of sorted){

    if(br.end <= cursor) continue;

    if(br.start > cursor){

      const workSeg =
        br.start.getTime() -
        cursor.getTime();

      if(workSeg >= remainingMs){
        cursor =
          new Date(
            cursor.getTime() +
            remainingMs
          );
        remainingMs = 0;
        break;
      }

      remainingMs -= workSeg;
      cursor = new Date(br.end);

    }else{

      cursor =
        new Date(
          Math.max(
            cursor.getTime(),
            br.end.getTime()
          )
        );

    }
  }

  if(remainingMs > 0){
    cursor =
      new Date(
        cursor.getTime() +
        remainingMs
      );
  }

  return cursor;
}


/* =========================================================
   WORKING HOURS CỦA TỪNG NGÀY
   ========================================================= */

// Một lần cập nhật hỏi cùng một ngày hàng trăm lần: nhớ lại kết quả.
const dayWindowCache = new Map();
function getDayProductionWindow(date, config){
  if(config !== state.config) return buildDayWindow(date, config);
  const key = fmtYMD(date);
  let found = dayWindowCache.get(key);
  if(!found){
    found = buildDayWindow(date, config);
    dayWindowCache.set(key, found);
  }
  return found;
}

function buildDayWindow(date, config){

  // Ngày KHSX 10,5h làm từ 07:00 đến 19:00.
  const isLongDay =
    Math.abs((plannedHours(date) || 0) - 10.5) < 1e-9;

  const start =
    dateAtTime(date, isLongDay ? "07:00" : config.shiftStart);

  if((config.holidays || []).includes(fmtYMD(date))){
    return { start, end:start, breaks:[], workSeconds:0, planned:false };
  }

  /*
    Nếu tháng này đã có KHSX:
    KHSX là nguồn dữ liệu chính.
  */

  const hours = plannedHours(date);

  if(hours !== null){

    if(hours <= 0){

      return {
        start,
        end:start,
        breaks:[],
        workSeconds:0,
        planned:true
      };

    }

    /*
      Working Hours trong KHSX là số giờ LÀM VIỆC
      THỰC TẾ, không tính giờ nghỉ. Nên "end" phải
      được tính bằng cách cộng dồn thời gian làm việc,
      nhảy qua các khoảng nghỉ (break) — chứ không phải
      cộng thẳng "hours" vào giờ bắt đầu ca.
    */

    const rawBreaks =
      (config.breaks || [])
        .map(b => ({
          start: dateAtTime(date,b.start),
          end: dateAtTime(date,b.end)
        }));

    /*
      NGÀY TĂNG CA: nếu Working Hours của ngày này (lấy từ
      KHSX) lớn hơn số giờ làm bình thường, coi đây là ngày
      có tăng ca — cộng thêm khoảng nghỉ tăng ca (otBreak)
      vào danh sách break để trừ đúng, KHÔNG áp dụng cho các
      ngày làm bình thường.
    */
    const normalHours =
      getNormalWorkingHours(config);

    const otBreak =
      config.otBreak;

    if(
      otBreak &&
      otBreak.enabled &&
      otBreak.start &&
      otBreak.end &&
      hours > normalHours + 1e-9
    ){
      rawBreaks.push({
        start: dateAtTime(date, otBreak.start),
        end: dateAtTime(date, otBreak.end)
      });
    }

    // Gộp các giờ nghỉ trùng nhau để không bị trừ 2 lần.
    const breaks = [];
    rawBreaks
      .filter(b => b.end > b.start)
      .sort((x,y) => x.start - y.start)
      .forEach(b => {
        const last = breaks[breaks.length-1];
        if(last && b.start <= last.end){
          if(b.end > last.end) last.end = b.end;
        }else{
          breaks.push({start:b.start, end:b.end});
        }
      });

    // Không ngày nào chạy quá 19:00. Ngày 10,5h chốt đúng 19:00.
    const latestEnd = dateAtTime(date, "19:00");
    let end = computePlannedShiftEnd(start, hours, breaks);
    const capped = isLongDay || end > latestEnd;
    if(capped) end = latestEnd;

    const workSeconds =
      capped
        ? breaks.reduce(
            (sec,b) => sec - Math.max(0, Math.min(b.end,end) - Math.max(b.start,start)) / 1000,
            (end - start) / 1000
          )
        : hours * 3600;

return {

  start,

  /*
    Working Hours là khoảng thời gian
    được phép sản xuất của ngày đó
    (đã cộng thêm thời gian nghỉ nằm
    trong ca để đủ đúng số giờ làm
    việc thực tế theo KHSX).
  */
  end,

  breaks:
    breaks.filter(b =>
      b.end > start &&
      b.start < end
    ),

  workSeconds,

  planned:true

};
  }


  /*
    Nếu tháng chưa có KHSX:
    giữ cơ chế cũ để app không chết.
  */

  const end =
    dateAtTime(date, config.shiftEnd);

  let ms =
    Math.max(0,end-start);

  for(const b of getBaseBreaks(date,config)){

    const bs =
      b.start < start
        ? start
        : b.start;

    const be =
      b.end > end
        ? end
        : b.end;

    if(be > bs){
      ms -= be-bs;
    }
  }

  return {

    start,
    end,

    breaks:getBaseBreaks(
      date,
      config
    ),

    workSeconds:
      Math.max(0,ms/1000),

    planned:false
  };
}


/* =========================================================
   TÍNH SỐ GIÂY SẢN XUẤT ĐÃ TRÔI QUA
   ========================================================= */

function workSecondsUntilFromWindow(
  window,
  uptoTime
){

  if(
    window.workSeconds <= 0 ||
    uptoTime <= window.start
  ){
    return 0;
  }

  const target =
    new Date(uptoTime);

  let remaining =
    Math.min(
      window.workSeconds,
      Math.max(
        0,
        (target-window.start)/1000
      )
    );


  /*
    Trừ thời gian nghỉ.
    OT sau shiftEnd không có break.
  */

  for(const b of window.breaks){

    if(target <= b.start)
      break;

    const bs =
      b.start > window.start
        ? b.start
        : window.start;

    const be =
      b.end < target
        ? b.end
        : target;

    if(be > bs){

      remaining -=
        (be-bs)/1000;
    }
  }

  return Math.max(
    0,
    Math.min(
      window.workSeconds,
      remaining
    )
  );
}


/* =========================================================
   CỘNG THÊM X GIÂY SẢN XUẤT
   ========================================================= */

function addProductionSeconds(
  date,
  seconds,
  config
){

  const window =
    getDayProductionWindow(
      date,
      config
    );

  if(
    window.workSeconds <= 0 ||
    seconds <= 0
  ){
    return new Date(window.start);
  }

  let remaining =
    Math.min(
      seconds,
      window.workSeconds
    );

  let cursor =
    new Date(window.start);


  for(const b of window.breaks){

    if(b.end <= cursor)
      continue;

    if(b.start > cursor){

      const chunk =
        (b.start-cursor)/1000;

      if(remaining <= chunk){

        return new Date(
          cursor.getTime() +
          remaining*1000
        );
      }

      remaining -= chunk;
    }

    if(b.end > cursor){

      cursor =
        new Date(b.end);
    }
  }

  return new Date(
    cursor.getTime() +
    remaining*1000
  );
}


/* =========================================================
   CỘNG DỒN THỜI GIAN SẢN XUẤT — CÓ THỂ VẮT QUA NHIỀU NGÀY

   Dùng để tính exitTime: xe cần đi qua đủ "capacity"
   khoang × takt giây SẢN XUẤT THỰC TẾ mới ra khỏi chuyền.
   Ban đêm / ngoài ca / ngày nghỉ / giờ nghỉ giữa ca đều
   KHÔNG được tính — chuyền chỉ "trôi" trong giờ làm việc.
   ========================================================= */

function advanceProductionTime(startDate, seconds, config){

  let cursor =
    new Date(startDate);

  let remaining =
    seconds;

  const safetyLimit =
    3700;

  for(
    let d = 0;
    d < safetyLimit && remaining > 0;
    d++
  ){

    const window =
      getDayProductionWindow(
        cursor,
        config
      );

    const dayCursor =
      cursor < window.start
        ? new Date(window.start)
        : new Date(cursor);

    if(
      window.workSeconds > 0 &&
      dayCursor < window.end
    ){

      const sortedBreaks =
        (window.breaks || [])
          .slice()
          .sort((a,b)=>a.start-b.start);

      let segCursor =
        dayCursor;

      for(const br of sortedBreaks){

        if(br.end <= segCursor) continue;

        if(br.start > segCursor){

          const chunk =
            (br.start.getTime() -
             segCursor.getTime()) / 1000;

          if(remaining <= chunk){
            return new Date(
              segCursor.getTime() +
              remaining * 1000
            );
          }

          remaining -= chunk;
          segCursor = new Date(br.end);

        }else{

          segCursor =
            new Date(
              Math.max(
                segCursor.getTime(),
                br.end.getTime()
              )
            );

        }
      }

      const tailChunk =
        (window.end.getTime() -
         segCursor.getTime()) / 1000;

      if(tailChunk > 0){

        if(remaining <= tailChunk){
          return new Date(
            segCursor.getTime() +
            remaining * 1000
          );
        }

        remaining -= tailChunk;

      }
    }

    // Sang ngày kế tiếp, tính lại window từ đầu ngày đó
    cursor =
      new Date(window.start.getTime());
    cursor.setDate(cursor.getDate() + 1);
    cursor.setHours(0,0,0,0);

  }

  return cursor;
}


/* =========================================================
   CỘNG DỒN THEO SỐ XE (KHÔNG PHẢI GIÂY) — VẮT QUA NHIỀU NGÀY

   Dùng riêng cho exitTime: hành trình 1 xe đi qua "capacity"
   khoang có thể vắt qua nhiều ngày có UPH/takt KHÁC NHAU
   (KHSX suy ngược UPH mỗi ngày = Planned Qty / Working Hours).
   Không thể quy đổi capacity ra "số giây" một lần duy nhất
   (như advanceProductionTime) vì mỗi ngày có thể có số giây/xe
   khác nhau — phải đếm XE, dùng đúng takt của ngày đang đi qua.
   ========================================================= */

function advanceProductionCars(startDate, carsToAdvance, config){

  let cursor =
    new Date(startDate);

  let remainingCars =
    carsToAdvance;

  const safetyLimit =
    3700;

  for(
    let d = 0;
    d < safetyLimit && remainingCars > 0;
    d++
  ){

    const window =
      getDayProductionWindow(
        cursor,
        config
      );

    const takt =
      taktForDate(cursor);

    const dayCursor =
      cursor < window.start
        ? new Date(window.start)
        : new Date(cursor);

    if(
      window.workSeconds > 0 &&
      dayCursor < window.end
    ){

      const sortedBreaks =
        (window.breaks || [])
          .slice()
          .sort((a,b)=>a.start-b.start);

      let segCursor =
        dayCursor;

      for(const br of sortedBreaks){

        if(br.end <= segCursor) continue;

        if(br.start > segCursor){

          const chunkSeconds =
            (br.start.getTime() -
             segCursor.getTime()) / 1000;

          const carsInChunk =
            Math.floor(chunkSeconds / takt);

          if(remainingCars <= carsInChunk){
            return new Date(
              segCursor.getTime() +
              remainingCars * takt * 1000
            );
          }

          remainingCars -= carsInChunk;
          segCursor = new Date(br.end);

        }else{

          segCursor =
            new Date(
              Math.max(
                segCursor.getTime(),
                br.end.getTime()
              )
            );

        }
      }

      const tailSeconds =
        (window.end.getTime() -
         segCursor.getTime()) / 1000;

      const carsInTail =
        Math.floor(tailSeconds / takt);

      if(remainingCars <= carsInTail){
        return new Date(
          segCursor.getTime() +
          remainingCars * takt * 1000
        );
      }

      remainingCars -= carsInTail;

    }

    cursor =
      new Date(window.start.getTime());
    cursor.setDate(cursor.getDate() + 1);
    cursor.setHours(0,0,0,0);

  }

  return cursor;
}


/* =========================================================
   THỜI ĐIỂM KẾT THÚC NGÀY SẢN XUẤT
   ========================================================= */

function dayEndTime(date,config){

  const window =
    getDayProductionWindow(
      date,
      config
    );

  if(window.workSeconds <= 0)
    return window.start;

  return addProductionSeconds(
    date,
    window.workSeconds,
    config
  );
}


/* =========================================================
   TỔNG GIỜ SẢN XUẤT TỪ MỐC ĐẦU
   ========================================================= */

function elapsedWorkSeconds(
  anchorDate,
  currentDate,
  config
){

  if(currentDate <= anchorDate)
    return 0;

  let total=0;

  let day =
    startOfDay(anchorDate);

  const lastDay =
    startOfDay(currentDate);

  const anchorDay =
    startOfDay(anchorDate);


  while(day <= lastDay){

    const window =
      getDayProductionWindow(
        day,
        config
      );

    const segStart =
      day.getTime() === anchorDay.getTime()
        ? new Date(
            Math.max(
              anchorDate.getTime(),
              window.start.getTime()
            )
          )
        : window.start;


    if(window.workSeconds > 0){

      const segEnd =
        day.getTime() === lastDay.getTime()
          ? currentDate
          : dayEndTime(day,config);

      if(segEnd > segStart){

        const before =
          workSecondsUntilFromWindow(
            window,
            segStart
          );

        const after =
          workSecondsUntilFromWindow(
            window,
            segEnd
          );

        total +=
          Math.max(
            0,
            after-before
          );
      }
    }

    day =
      addDays(day,1);
  }

  return total;
}


/* =========================================================
   ĐỔI SỐ GIÂY SẢN XUẤT -> DATETIME
   ========================================================= */

function dateFromElapsedWorkSeconds(
  anchorDate,
  targetSeconds,
  config
){

  let remaining =
    Math.max(
      0,
      targetSeconds
    );

  let day =
    startOfDay(anchorDate);

  let first=true;


  for(
    let guard=0;
    guard<100000;
    guard++
  ){

    const window =
      getDayProductionWindow(
        day,
        config
      );

    const segStart =
      first
        ? new Date(
            Math.max(
              anchorDate.getTime(),
              window.start.getTime()
            )
          )
        : window.start;

    first=false;


    if(window.workSeconds <= 0){

      day =
        addDays(day,1);

      continue;
    }


    const already =
      workSecondsUntilFromWindow(
        window,
        segStart
      );

    const available =
      Math.max(
        0,
        window.workSeconds -
        already
      );


    if(remaining <= available){

      return addProductionSeconds(
        day,
        already + remaining,
        config
      );
    }


    remaining -= available;

    day =
      addDays(day,1);
  }

  return new Date(anchorDate);
}


/* =========================================================
   ANCHOR
   ========================================================= */

function getAnchor(config){

  // Giờ bắt đầu ca thực của ngày đầu (có thể là 07:00).
  return getDayProductionWindow(
    new Date(`${config.lineStartDate}T12:00:00`),
    config
  ).start;
}


/* =========================================================
   TRẠNG THÁI CA
   ========================================================= */

function getShiftStatus(config,now){

  const window =
    getDayProductionWindow(
      now,
      config
    );

  if(window.workSeconds <= 0)
    return "holiday";

  const end =
  window.end;

  if(
    now < window.start ||
    now > end
  ){
    return "idle";
  }

  for(const b of window.breaks){

    if(
      now >= b.start &&
      now < b.end
    ){
      return "break";
    }
  }

  return "running";
}


/* =========================================================
   SIMULATION ENGINE
   ========================================================= */

function capacity(config){

  return (
    config.capTrim +
    config.capChassis +
    config.capFinal
  );
}

/* =========================================================
   BẢNG TRA CỨU NGÀY → TỔNG SỐ XE CỘNG DỒN (CACHE)

   computeCurrentTick() và computeEntryTimeForTick() vốn
   phải DUYỆT LẠI TỪ ĐẦU (từ lineStartDate) mỗi lần gọi để
   tìm "tick này/ngày này nằm ở đâu" — càng mô phỏng xa,
   số ngày phải duyệt lại càng nhiều, gây giật/lag.

   Bảng này lưu sẵn từng ngày đã tính 1 LẦN DUY NHẤT, mở
   rộng dần về sau khi cần, KHÔNG bao giờ tính lại từ đầu.
   Phải xoá cache (dayIndexReset()) mỗi khi cấu hình
   (lineStartDate/shiftStart/breaks) hoặc KHSX thay đổi.
   ========================================================= */

let _dayIndexEntries = [];
let _dayIndexAnchorTime = null;

/*
  LƯU Ý QUAN TRỌNG (đã từng gây lag nặng khi mô phỏng chạy xa):
  nếu truy vấn 1 tick/ngày vượt quá tổng sản lượng đã lên kế
  hoạch (ví dụ exitTime = tick+capacity gần/sau ngày cuối có
  KHSX), "shouldContinue" sẽ KHÔNG BAO GIỜ false — mỗi lần gọi
  dayIndexExtendWhile() sẽ mở rộng cache thêm tối đa 3700 ngày
  MỚI (không phải tính lại, mà CỘNG THÊM), khiến mảng cache
  phình vô hạn qua nhiều lần gọi (3700 -> 7400 -> 11100 -> ...).
  Phải có: (1) trần cứng tổng số entry, và (2) cờ "đã hết kế
  hoạch" để dừng mở rộng hẳn sau một khoảng dài liên tục không
  có ngày nào còn sản lượng.
*/
let _dayIndexPlanExhausted = false;

const DAY_INDEX_MAX_ENTRIES = 3700;
const DAY_INDEX_EMPTY_RUN_LIMIT = 400;

function dayIndexReset(){
  dayWindowCache.clear();
  _dayIndexEntries = [];
  _dayIndexAnchorTime = null;
  _dayIndexPlanExhausted = false;
}

function dayIndexExtendWhile(anchor, config, shouldContinue){

  if(
    _dayIndexAnchorTime === null ||
    _dayIndexAnchorTime !== anchor.getTime()
  ){
    _dayIndexEntries = [];
    _dayIndexAnchorTime = anchor.getTime();
    _dayIndexPlanExhausted = false;
  }

  if(_dayIndexPlanExhausted){
    return;
  }

  let cum =
    _dayIndexEntries.length
      ? _dayIndexEntries[_dayIndexEntries.length-1].cumAfter
      : 0;

  let cursor =
    _dayIndexEntries.length
      ? new Date(
          _dayIndexEntries[_dayIndexEntries.length-1]
            .date.getTime() + 86400000
        )
      : new Date(anchor);

  let emptyRun = 0;

  while(
    shouldContinue(_dayIndexEntries, cum) &&
    _dayIndexEntries.length < DAY_INDEX_MAX_ENTRIES
  ){

    const date =
      new Date(cursor);

    const window =
      getDayProductionWindow(
        date,
        config
      );

    let qty = 0;

    if(window.planned){
      const q = plannedQty(date);
      if(q !== null && q > 0) qty = q;
    }

    if(qty > 0){
      emptyRun = 0;
    }else{
      emptyRun++;
    }

    const cumBefore = cum;
    cum += qty;

    _dayIndexEntries.push({
      date,
      cumBefore,
      qty,
      cumAfter: cum
    });

    cursor =
      new Date(cursor.getTime() + 86400000);

    if(emptyRun >= DAY_INDEX_EMPTY_RUN_LIMIT){

      /*
        Rất nhiều ngày liên tục không có sản lượng -> coi như
        đã hết dữ liệu KHSX thật sự, dừng mở rộng cache hẳn.
        Các tick/ngày sau điểm này sẽ không tìm thấy entry
        (trả về null) — nơi gọi (computeEntryTimeForTick,
        computeCurrentTick) đã có fallback xử lý null từ trước.
      */

      _dayIndexPlanExhausted = true;
      break;

    }

  }

}

/*
  Tìm entry mà tick nằm trong đó
  (cumBefore < tick <= cumAfter).
  Nhị phân trên mảng đã sắp xếp theo ngày (cumAfter tăng dần).
*/
function dayIndexFindForTick(tick, anchor, config){

  dayIndexExtendWhile(
    anchor,
    config,
    (entries, cum) => cum < tick
  );

  let lo = 0;
  let hi = _dayIndexEntries.length - 1;

  while(lo <= hi){

    const mid = (lo + hi) >> 1;
    const e = _dayIndexEntries[mid];

    if(e.qty > 0 && tick > e.cumBefore && tick <= e.cumAfter){
      return e;
    }

    if(tick <= e.cumBefore){
      hi = mid - 1;
    }else{
      lo = mid + 1;
    }

  }

  return null;

}

/*
  Tìm entry của đúng 1 ngày cụ thể (để lấy cumBefore của
  ngày đó — dùng cho computeCurrentTick tính phần "hôm nay").
*/
function dayIndexFindForDate(date, anchor, config){

  const key =
    fmtYMD(date);

  dayIndexExtendWhile(
    anchor,
    config,
    (entries) =>
      entries.length === 0 ||
      fmtYMD(entries[entries.length-1].date) < key
  );

  for(const e of _dayIndexEntries){
    if(fmtYMD(e.date) === key){
      return e;
    }
  }

  return null;

}


function computeCurrentTick(){

  const now =
    new Date(state.simTime);

  const anchor =
    getAnchor(state.config);

  /*
    Tick = số xe được phép vào chuyền
    tính từ đầu kế hoạch đến thời điểm hiện tại.

    Mỗi ngày:
      - Working Hours quyết định thời gian chạy
      - Planned Qty quyết định số xe tối đa
      - UPH/Takt quyết định tốc độ vào xe

    Dùng bảng tra cứu để lấy tổng số xe của TẤT CẢ
    các ngày TRƯỚC hôm nay (đã tính sẵn, O(1)/O(log n)),
    chỉ tự tính riêng phần "hôm nay" (ngày đang dở).
  */

  const todayEntry =
    dayIndexFindForDate(
      now,
      anchor,
      state.config
    );

  if(!todayEntry){
    return 0;
  }

  let totalTicks =
    todayEntry.cumBefore;

  const window =
    getDayProductionWindow(
      now,
      state.config
    );

  if(window.planned){

    const start =
      window.start;

    const end =
      window.end;

    if(now >= start){

      let effectiveEnd;

      if(now.getTime() < end.getTime()){
        effectiveEnd = now;
      }else{
        effectiveEnd = end;
      }

      let workSeconds = 0;

      if(effectiveEnd > start){

        workSeconds =
          (effectiveEnd.getTime() -
           start.getTime()) / 1000;

        const breaks =
          window.breaks || [];

        for(const br of breaks){

          const bs = br.start.getTime();
          const be = br.end.getTime();

          const overlapStart =
            Math.max(start.getTime(), bs);

          const overlapEnd =
            Math.min(effectiveEnd.getTime(), be);

          if(overlapEnd > overlapStart){
            workSeconds -=
              (overlapEnd - overlapStart) / 1000;
          }

        }

        workSeconds =
          Math.max(0, workSeconds);

      }

      // Xe đầu vào ngay đầu ca, nên số xe = số nhịp đã qua + 1.
      let dayTicks =
        Math.floor(
          workSeconds /
          taktForDate(now) + 1e-6
        ) + 1;

      const qty =
        plannedQty(now);

      if(qty !== null){
        dayTicks =
          Math.min(dayTicks, qty);
      }

      totalTicks += dayTicks;

    }

  }

  return Math.max(0, totalTicks);
}



function nextAvailableLot(
  lots,
  consumedMap
){

  for(const lot of lots){

    const consumed =
      consumedMap[lot.id] || 0;

    if(
      consumed <
      lot.originalQty
    ){
      return lot;
    }
  }

  return null;
}


/* =========================================================
   TÍNH ENTRYTIME CHO 1 TICK BẤT KỲ (không cần tuần tự)

   Trích xuất từ vòng lặp "tìm ngày cho tick" bên dưới,
   để dùng lại y hệt cho cả entryTime (tick hiện tại) LẪN
   exitTime (tick hiện tại + capacity) — đảm bảo
   exitTime(xe N) === entryTime(xe N+capacity) TUYỆT ĐỐI,
   vì khi chuyền đã đầy, 1 xe vào chuyền ĐỒNG THỜI với
   đúng 1 xe ra chuyền, bất kể UPH ngày đó là bao nhiêu.
   ========================================================= */

function computeEntryTimeForTick(tick, anchor, config){

  const entry =
    dayIndexFindForTick(
      tick,
      anchor,
      config
    );

  if(!entry){
    return null;
  }

  const foundDate =
    entry.date;

  const foundIndex =
    tick - entry.cumBefore;

  const window =
    getDayProductionWindow(
      foundDate,
      config
    );

  const targetSeconds =
    (foundIndex - 1) *
    taktForDate(foundDate);

  return advanceProductionTime(
    window.start,
    targetSeconds,
    config
  );

}


function syncEntryLog(
  ctx,
  targetTick
){

  const currentLength =
    ctx.entryLog.length;


  if(
    targetTick <=
    currentLength
  ){

    return;

  }


  const anchor =
    getAnchor(ctx.config);


  for(
    let tick =
      currentLength + 1;

    tick <= targetTick;

    tick++
  ){

    /*
      entryTime của chính tick này.
    */

    const entryTime =
      computeEntryTimeForTick(
        tick,
        anchor,
        ctx.config
      );

    if(!entryTime){
      break;
    }


    /*
      Tìm LOT tiếp theo còn xe để gán cho tick này,
      dựa trên consumedMap (đang tiêu thụ tới đâu
      trong từng LOT theo thứ tự hàng đợi).

      LƯU Ý: đây là logic đã bị thiếu trong bản trước
      (hàm nextAvailableLot tồn tại nhưng chưa từng
      được gọi) — khiến mọi tick mới sinh ra không có
      code/model/spec/exitTime/unitIndex/totalQty.
    */

    const lot =
      nextAvailableLot(
        ctx.lots,
        ctx.consumedMap
      );

    let entry;

    if(lot){

      const consumedBefore =
        ctx.consumedMap[lot.id] || 0;

      const unitIndex =
        consumedBefore + 1;

      ctx.consumedMap[lot.id] =
        unitIndex;

      /*
        exitTime CHÍNH LÀ entryTime của xe thứ
        (N + capacity) — vì khi chuyền đã đầy,
        1 xe vào chuyền đồng thời với đúng 1 xe
        ra chuyền, bất kể UPH ngày đó thế nào.
        Tính bằng ĐÚNG hàm dùng cho entryTime để
        đảm bảo 2 giá trị này không bao giờ lệch nhau.
      */

      const exitTick =
        tick + capacity(ctx.config);

      const exitTime =
        computeEntryTimeForTick(
          exitTick,
          anchor,
          ctx.config
        ) ||
        advanceProductionCars(
          entryTime,
          capacity(ctx.config),
          ctx.config
        );

      entry = {

        tick,

        entryTime:
          entryTime.toISOString(),

        exitTime:
          exitTime.toISOString(),

        lotId:
          lot.id,

        code:
          lot.code,

        model:
          lot.model,

        spec:
          lot.spec,

        unitIndex,

        totalQty:
          lot.originalQty,

        empty:
          false

      };

    }else{

      /*
        Hết LOT khả dụng: tick vẫn diễn ra
        (chuyền vẫn "chạy"), nhưng không có
        xe/LOT thực để gán — coi là ô trống.
      */

      entry = {

        tick,

        entryTime:
          entryTime.toISOString(),

        exitTime:
          null,

        lotId:
          null,

        code:
          null,

        model:
          null,

        spec:
          null,

        unitIndex:
          null,

        totalQty:
          null,

        empty:
          true

      };

    }

    ctx.entryLog.push(entry);

  }

}


   function lockActualHistory(){

  /*
    Chỉ REAL TIME mới được xác nhận
    lịch sử thực tế.
  */

  if(!isRealtimeMode()){
    return;
  }


  if(
    !Array.isArray(state.entryLog)
  ){
    state.entryLog = [];
  }


  const now =
    new Date();


  let actualTick = 0;


  for(const entry of state.entryLog){

    if(
      !entry ||
      !entry.entryTime
    ){
      continue;
    }


    const t =
      new Date(entry.entryTime);


    if(
      !isNaN(t.getTime()) &&
      t <= now
    ){

      actualTick =
        Math.max(
          actualTick,
          Number(entry.tick) || 0
        );

    }

  }


  /*
    Nếu trước đó entryLog có chứa
    dữ liệu mô phỏng tương lai,
    loại phần tương lai đó khỏi
    lịch sử thực tế.
  */

  if(
    state.entryLog.length >
    actualTick
  ){

    state.entryLog =
      state.entryLog.slice(
        0,
        actualTick
      );

  }


  /*
    Đây là mốc lịch sử thực tế cuối cùng.
  */

  state.actualThrough =
    actualTick;


  /*
    Đồng bộ lại consumedMap từ
    lịch sử thực tế.
  */

  state.consumedMap =
    rebuildConsumedMapFromLog(
      state.entryLog
    );

}

/* =========================================================
   VIEW DATA
   ========================================================= */

let simulationViewLog = [];
let simulationViewConsumedMap = {};


function getActiveEntryLog(){

  if(state.timeMode === "simulation"){
    return simulationViewLog;
  }

  return state.entryLog;
}


function getActiveConsumedMap(){

  if(state.timeMode === "simulation"){
    return simulationViewConsumedMap;
  }

  return state.consumedMap;
}


function rebuildConsumedMapFromLog(log){

  const map = {};

  for(const e of log){

    if(!e || e.empty){
      continue;
    }

    map[e.lotId] =
      (map[e.lotId] || 0) + 1;
  }

  return map;
}


/* =========================================================
   RECOMPUTE
   ========================================================= */

function recompute(){
  dayWindowCache.clear();

  const ct =
    computeCurrentTick(
      state.config,
      state.simTime
    );

  /* -------------------------------------------------------
     REAL TIME
     ------------------------------------------------------- */

  if(isRealtimeMode()){

    const ctx = {

      config:state.config,

      lots:state.lots,

      consumedMap:
        state.consumedMap,

      entryLog:
        state.entryLog

    };


    /*
      REAL TIME được phép ghi thêm
      lịch sử thực tế.
    */

    syncEntryLog(
      ctx,
      ct
    );


    state.currentTick = ct;


    /*
      Xác nhận và khóa lịch sử thực tế.
    */

    lockActualHistory();


    simulationViewLog = [];
    simulationViewConsumedMap = {};

    return;
  }


  /* -------------------------------------------------------
     SIMULATION
     ------------------------------------------------------- */

  /*
    TUYỆT ĐỐI KHÔNG ghi vào state.entryLog.

    Chỉ lấy lịch sử thực tế làm nền,
    sau đó tạo một bản mô phỏng tạm thời.
  */

  const actualCount =
    Math.min(
      Number(state.actualThrough || 0),
      state.entryLog.length
    );


  /*
    Nếu actualThrough chưa có dữ liệu
    thì coi toàn bộ entryLog hiện tại
    là lịch sử đã có.
  */

  const safeActualCount =
    actualCount > 0
      ? actualCount
      : state.entryLog.length;


  const baseCount =
    Math.min(
      ct,
      safeActualCount
    );


  const simulatedLog =
    state.entryLog.slice(
      0,
      baseCount
    );


  const simulatedConsumedMap =
    rebuildConsumedMapFromLog(
      simulatedLog
    );


  const ctx = {

    config:state.config,

    lots:state.lots,

    consumedMap:
      simulatedConsumedMap,

    entryLog:
      simulatedLog

  };


  /*
    Nếu đang mô phỏng tới tương lai,
    chỉ tạo thêm dữ liệu trong bản sao.
  */

  syncEntryLog(
    ctx,
    ct
  );


  simulationViewLog =
    ctx.entryLog;

  simulationViewConsumedMap =
    ctx.consumedMap;


  state.currentTick = ct;

}
   function projectEndOfDay(){

  const todayEntry =
    dayIndexFindForDate(
      new Date(state.simTime),
      getAnchor(state.config),
      state.config
    );

  const targetTick =
    Math.max(
      state.currentTick,
      todayEntry ? todayEntry.cumAfter : 0
    );


  /*
    Forecast không được sửa
    lịch sử thực tế.

    Lấy bản VIEW hiện tại làm nền.
  */

  const activeLog =
    getActiveEntryLog();

  const activeConsumedMap =
    getActiveConsumedMap();


  const ctx = {

    config:
      state.config,

    lots:
      state.lots,

    consumedMap:
      Object.assign(
        {},
        activeConsumedMap
      ),

    entryLog:
      activeLog.slice()

  };


  syncEntryLog(
    ctx,
    targetTick
  );


  return ctx.entryLog;
}
   function getLinePositions(){

  const log =
    getActiveEntryLog();

  const cap =
    capacity(state.config);

  const positions =
    new Array(cap).fill(null);


  for(
    let pos = 1;
    pos <= cap;
    pos++
  ){

    const tick =
      state.currentTick -
      pos +
      1;


    if(
      tick >= 1 &&
      tick <= log.length
    ){

      positions[pos - 1] =
        log[tick - 1];

    }

  }


  return positions;
}
/* =========================================================
   KHSX IMPORT
   ========================================================= */

let planImportCtx = {
  workbook:null,
  parsedDays:[],
  planMonth:"",
  sheetName:""
};


function monthNumberFromText(text){

  const map = {
    january:1,
    february:2,
    march:3,
    april:4,
    may:5,
    june:6,
    july:7,
    august:8,
    september:9,
    october:10,
    november:11,
    december:12
  };

  const s =
    String(text || "").toLowerCase();

  for(const [name,num]
      of Object.entries(map)){

    if(
      new RegExp(
        `\\b${name}\\b`,
        "i"
      ).test(s)
    ){
      return num;
    }
  }

  return null;
}


function detectPlanMonth(
  rows,
  sheetName
){

  const title =
    rows
      .slice(0,8)
      .flat()
      .join(" ");

  const yearMatch =
    title.match(
      /\b(20\d{2})\b/
    );

  const year =
    yearMatch
      ? Number(yearMatch[1])
      : new Date().getFullYear();

  const month =
    monthNumberFromText(title) ||
    monthNumberFromText(sheetName);

  if(!month){

    throw new Error(
      "Không xác định được tháng trong file KHSX."
    );
  }

  return (
    `${year}-${String(month).padStart(2,"0")}`
  );
}


function findDayRow(rows){

  for(
    let r=0;
    r<Math.min(rows.length,20);
    r++
  ){

    const cols =
      (rows[r] || [])
        .map((v,c)=>({v,c}))
        .filter(x =>
          Number.isInteger(
            Number(
              String(x.v).trim()
            )
          ) &&
          Number(x.v)>=1 &&
          Number(x.v)<=31
        );

    if(cols.length >= 5){

      return {

        row:r,

        cols:
          cols.map(x=>x.c)

      };
    }
  }

  throw new Error(
    "Không tìm thấy dòng ngày."
  );
}


function findWorkingHoursRow(rows){

  for(
    let r=0;
    r<Math.min(rows.length,20);
    r++
  ){

    const text =
      (rows[r] || [])
        .map(v =>
          String(v ?? "")
            .replace(/\n/g," ")
            .trim()
        )
        .join(" ");

    if(
      /working\s*(hours?|hous?)/i
        .test(text)
    ){

      return r;
    }
  }

  throw new Error(
    "Không tìm thấy dòng Working Hours."
  );
}

function findPlannedQtyRow(rows, dayRow, hoursRow){

  for(
    let r=0;
    r<Math.min(rows.length,20);
    r++
  ){

    const text =
      (rows[r] || [])
        .map(v =>
          String(v ?? "")
            .replace(/\n/g," ")
            .trim()
        )
        .join(" ");

    if(
      /planned\s*(qty|quantity)|production\s*(qty|quantity)|quantity|\bqty\b|số\s*lượng/i.test(text)
      &&
      r !== dayRow &&
      r !== hoursRow
    ){

      return r;

    }

  }


  /*
    Không tìm thấy nhãn "Qty"/"Quantity"/"Số lượng":
    fallback về dòng NGAY DƯỚI dòng Working Hours,
    vì cấu trúc phổ biến của KHSX là
    Day -> (Weekday) -> Working Hours -> Planned Qty.
  */

  const fallback =
    hoursRow + 1;

  if(
    fallback !== dayRow &&
    fallback < rows.length
  ){

    return fallback;

  }

  return null;
}
function parseProductionPlanSheet(
  sheetName
){

  const ws =
    planImportCtx
      .workbook
      .Sheets[sheetName];

  const rows =
    XLSX.utils.sheet_to_json(
      ws,
      {
        header:1,
        raw:false,
        defval:""
      }
    );


  const dayInfo =
    findDayRow(rows);

  const hoursRow =
  findWorkingHoursRow(rows);

const qtyRow =
  findPlannedQtyRow(
    rows,
    dayInfo.row,
    hoursRow
  );

  const planMonth =
    detectPlanMonth(
      rows,
      sheetName
    );


  const [
    year,
    month
  ] =
    planMonth
      .split("-")
      .map(Number);


  const lastDay =
    new Date(
      year,
      month,
      0
    ).getDate();


  const days=[];


  for(
    const c
    of dayInfo.cols
  ){

    const day =
      Number(
        String(
          rows[dayInfo.row][c]
        ).trim()
      );

    if(
      day < 1 ||
      day > lastDay
    ){
      continue;
    }


    const rawHours =
  rows[hoursRow]?.[c];

const hours =
  rawHours === "" ||
  rawHours == null
    ? 0
    : Number(
        String(rawHours)
          .replace(",",".")
      );


let plannedQty = 0;

if(qtyRow !== null){

  const rawQty =
    rows[qtyRow]?.[c];

  plannedQty =
    rawQty === "" ||
    rawQty == null
      ? 0
      : Number(
          String(rawQty)
            .trim()
            .replace(/[.,\s](?=\d{3}(\D|$))/g,"")
            .replace(",",".")
        );

}


if(
  !Number.isFinite(plannedQty) ||
  plannedQty < 0
){

  plannedQty = 0;

}


const workDate =
  `${year}-${String(month).padStart(2,"0")}-${String(day).padStart(2,"0")}`;

days.push({

  work_date:
    workDate,

  working_hours:
    hours,

  planned_qty:
    Math.round(
      plannedQty
    )

});
  }


  if(!days.length){

    throw new Error(
      "Không tìm thấy ngày/Working Hours hợp lệ."
    );
  }


  planImportCtx.parsedDays =
    days.sort(
      (a,b)=>
        a.work_date.localeCompare(
          b.work_date
        )
    );

  planImportCtx.planMonth =
    planMonth;

  planImportCtx.sheetName =
    sheetName;


  return planImportCtx.parsedDays;
}


function renderPlanPreview(){

  const table =
    $("#planPreviewTable");

  if(!table) return;


  table.innerHTML = `

    <thead>
      <tr>
        <th>Ngày</th>
        <th>Working Hours</th>
        <th>UPH</th>
        <th>Kế hoạch</th>
      </tr>
    </thead>

    <tbody>

      ${
        planImportCtx.parsedDays
          .map(d=>`

            <tr>
              <td>${escapeHtml(d.work_date)}</td>
              <td>${d.working_hours}</td>
              <td>${d.working_hours>0 ? (d.planned_qty/d.working_hours).toFixed(1) : "—"}</td>
              <td>${d.planned_qty}</td>
            </tr>

          `)
          .join("")
      }

    </tbody>
  `;
}


function resetPlanImportUI(){

  planImportCtx = {
    workbook:null,
    parsedDays:[],
    planMonth:"",
    sheetName:""
  };


  if($("#planFileInput"))
    $("#planFileInput").value="";

  if($("#planImportStep2"))
    $("#planImportStep2")
      .style.display="none";

  if($("#planImportConfirmBtn"))
    $("#planImportConfirmBtn")
      .style.display="none";

  if($("#planImportInfo"))
    $("#planImportInfo")
      .textContent="Chưa chọn file.";

  if($("#planPreviewTable"))
    $("#planPreviewTable")
      .innerHTML="";
}


function handleProductionPlanFile(file){

  const reader =
    new FileReader();


  reader.onload = e => {

    try{

      const wb =
        XLSX.read(
          new Uint8Array(
            e.target.result
          ),
          {type:"array"}
        );


      planImportCtx.workbook =
        wb;


      const select =
        $("#planSheetSelect");


      select.innerHTML =
        wb.SheetNames
          .map(
            n =>
              `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`
          )
          .join("");


      parseProductionPlanSheet(
        wb.SheetNames[0]
      );


      $("#planUphDisplay").value =
        state.config.uph;


      $("#planImportInfo")
        .textContent =
          `KHSX tháng ${planImportCtx.planMonth} · ` +
          `${planImportCtx.parsedDays.length} ngày · ` +
          `Working Hours × UPH`;


      renderPlanPreview();


      $("#planImportStep2")
        .style.display="block";


      $("#planImportConfirmBtn")
        .style.display="inline-block";


    }catch(err){

      console.error(
        "KHSX parse error:",
        err
      );

      toast(
        err.message ||
        "Không đọc được file KHSX."
      );
    }
  };


  reader.readAsArrayBuffer(file);
}


/* =========================================================
   SUPABASE KHSX
   ========================================================= */

function daysToPlanMap(days){

  const map={};

  for(const d of days || []){

    map[d.work_date] = {

      workingHours:
        Number(
          d.working_hours
        ) || 0,

      plannedQty:
        Number(
          d.planned_qty
        ) || 0
    };
  }

  return map;
}


async function fetchLatestPlanMonth(
  month
){

  const monthDate =
    `${month}-01`;


  const {
    data,
    error
  } =
    await supabaseClient
      .from("production_plans")
      .select(
        "id,plan_month,version,status,created_at,updated_at"
      )
      .eq(
        "plan_month",
        monthDate
      )
      .order(
        "version",
        {ascending:false}
      )
      .limit(1);


  if(error)
    throw error;


  if(!data?.length)
    return null;


  const plan =
    data[0];


  const {
    data:days,
    error:e2
  } =
    await supabaseClient
      .from("production_plan_days")
      .select(
        "work_date,working_hours,planned_qty"
      )
      .eq(
        "plan_id",
        plan.id
      )
      .order(
        "work_date",
        {ascending:true}
      );


  if(e2)
    throw e2;


  return {

    ...plan,

    days:
      daysToPlanMap(
        days || []
      )
  };
}


async function loadPlanMonth(
  month
){

  try{

    const plan =
      await fetchLatestPlanMonth(
        month
      );


    if(plan){

      state.productionPlans[month] = {

        id:plan.id,

        version:plan.version,

        status:plan.status,

        plan_month:
          plan.plan_month,

        days:
          plan.days
      };

      dayIndexReset();
    }

    return plan;

  }catch(e){

    console.error(
      "KHSX load error:",
      e
    );

    return null;
  }
}


async function loadPlansAround(date){

  const d =
    new Date(date);


  const current =
    monthKey(d);


  const next =
    monthKey(
      new Date(
        d.getFullYear(),
        d.getMonth()+1,
        1
      )
    );


  await Promise.all([

    loadPlanMonth(current),

    loadPlanMonth(next)

  ]);


  try{

    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(state)
    );

  }catch(e){}
}


async function ensurePlanForDate(
  date
){

  const month =
    monthKey(date);


  if(
    !state.productionPlans[month]
  ){

    await loadPlanMonth(month);
  }
}


/* =========================================================
   LƯU KHSX
   ========================================================= */

async function saveProductionPlan(){

  if(
    !planImportCtx.planMonth ||
    !planImportCtx.parsedDays.length
  ){

    toast(
      "Chưa có dữ liệu KHSX hợp lệ."
    );

    return;
  }


  const month =
    planImportCtx.planMonth;

  const today =
    new Date();

  const currentMonth =
    monthKey(today);

  const todayYmd =
    fmtYMD(today);


  try{

    $("#planImportConfirmBtn")
      .disabled=true;


    const previous =
      await fetchLatestPlanMonth(
        month
      );


    const previousMap =
      previous?.days || {};


    const incoming =
      daysToPlanMap(
        planImportCtx.parsedDays
      );


    const merged={};


    /*
      THÁNG HIỆN TẠI:

      Trước hôm nay:
        GIỮ KHSX CŨ

      Từ hôm nay:
        DÙNG KHSX MỚI
    */

if(month === currentMonth){

  /*
    NGÀY ĐÃ QUA:
    - Nếu đã có KHSX cũ -> giữ KHSX cũ
    - Nếu chưa có KHSX cũ -> lấy KHSX từ file mới

    TỪ HÔM NAY TRỞ ĐI:
    - luôn dùng KHSX mới
  */

  for(const [date, day] of Object.entries(incoming)){

    if(date < todayYmd){

      if(previousMap[date]){
        merged[date] = previousMap[date];
      }else{
        merged[date] = day;
      }

    }else{

      merged[date] = day;

    }

  }

  /*
    Bổ sung các ngày quá khứ chỉ có trong KHSX cũ
    nhưng file mới không chứa.
  */
  for(const [date, day] of Object.entries(previousMap)){

    if(
      date < todayYmd &&
      !merged[date]
    ){
      merged[date] = day;
    }

  }

}else{

  /*
    THÁNG TƯƠNG LAI:
    thay toàn bộ tháng
  */

  Object.assign(
    merged,
    incoming
  );
}

    const version =
      previous
        ? Number(previous.version)+1
        : 1;


    /*
      Archive TẤT CẢ các bản đang "current" của
      đúng tháng này — không chỉ đúng 1 dòng "previous"
      (version cao nhất). Nếu vì lý do gì đó có sẵn
      nhiều hơn 1 dòng "current" bị lạc trôi từ trước,
      cách archive theo "previous.id" cũ sẽ bỏ sót,
      khiến lần insert bản mới bị chặn bởi ràng buộc
      "chỉ 1 current / tháng" (production_plans_one_current_per_month_uq).
    */

    const {
      error: archiveError
    } =
      await supabaseClient
        .from("production_plans")
        .update({
          status:"archived",
          updated_at:
            new Date().toISOString()
        })
        .eq(
          "plan_month",
          `${month}-01`
        )
        .eq(
          "status",
          "current"
        );

    if(archiveError)
      throw archiveError;


    const status =
      month === currentMonth
        ? "current"
        : "planned";


    /*
      Tạo version mới
    */

    const {
      data:plan,
      error:e1
    } =
      await supabaseClient
        .from("production_plans")
        .insert({

          plan_month:
            `${month}-01`,

          version,

          status
        })
        .select()
        .single();


    if(e1)
      throw e1;


    /*
      Lưu từng ngày
    */

    const rows =
      Object.entries(
        merged
      )
      .map(
        ([work_date,day])=>({

          plan_id:
            plan.id,

          work_date,

          working_hours:
            day.workingHours,

          planned_qty:
            Math.round(
              day.plannedQty
            )
        })
      );


    if(rows.length){

      const {
        error:e2
      } =
        await supabaseClient
          .from(
            "production_plan_days"
          )
          .insert(rows);

      if(e2)
        throw e2;
    }


    /*
      Cập nhật cache local
    */

    state.productionPlans[month] = {

      id:plan.id,

      version:plan.version,

      status:plan.status,

      plan_month:
        plan.plan_month,

      days:
        daysToPlanMap(rows)
    };


    /*
      Nếu thay KHSX tháng hiện tại,
      mọi dữ liệu mô phỏng tương lai
      phải được tính lại.
    */

/*
  KHSX mới chỉ thay đổi cách tính
  thời gian từ thời điểm hiện tại trở đi.

  KHÔNG được sửa hoặc cắt entryLog
  vì entryLog là lịch sử thực tế.
*/

if(month === currentMonth){

  /*
    Không làm gì với state.entryLog.
    recompute() sẽ tự tạo lại phần
    mô phỏng tương lai nếu cần.
  */

}


    try{

      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify(state)
      );

    }catch(e){}


    dayIndexReset();
    recompute();
    renderAll();
    saveState();


    closeModal(
      "planImportModal"
    );

    resetPlanImportUI();


    toast(
      `Đã áp dụng KHSX tháng ${month} — Version ${version}.`
    );


  }catch(e){

    console.error(
      "KHSX save error:",
      e
    );

    toast(
      e.message ||
      "Không thể lưu KHSX."
    );

  }finally{

    $("#planImportConfirmBtn")
      .disabled=false;
  }
}
/* ---------------------------------------------------------
   5. DOM HELPERS
   --------------------------------------------------------- */
const $ = sel => document.querySelector(sel);
const $$ = sel => Array.from(document.querySelectorAll(sel));
function fmtTime(iso){ const d=new Date(iso); return d.toLocaleTimeString("vi-VN",{hour:"2-digit",minute:"2-digit"}); }
function fmtDateTime(iso){ if(!iso) return "—"; const d=new Date(iso); return d.toLocaleString("vi-VN",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"}); }
function toast(msg){
  const el = $("#toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=>el.classList.remove("show"), 2400);
}
function openModal(id){ $("#"+id).classList.add("open"); }
function closeModal(id){ $("#"+id).classList.remove("open"); }

function getLotColor(code){
  if(!code) return "#3a4557";
  if(!state.lotColors[code]){
    state.lotColors[code] = LOT_PALETTE[state.lotColorCounter % LOT_PALETTE.length];
    state.lotColorCounter++;
  }
  return state.lotColors[code];
}
function darken(hex, amt){
  const n = parseInt(hex.replace("#",""),16);
  const r = Math.max(0,(n>>16)-amt), g=Math.max(0,((n>>8)&0xff)-amt), b=Math.max(0,(n&0xff)-amt);
  return `rgb(${r},${g},${b})`;
}
function swatch(code){ return `<span class="swatch" style="background:${getLotColor(code)}"></span>`; }

/* ---------------------------------------------------------
   6. RENDERING
   --------------------------------------------------------- */
function renderClock(){
  const now = new Date(state.simTime);
  $("#simClockDisplay").textContent = now.toLocaleTimeString("vi-VN",{hour12:false});
  $("#simDateDisplay").textContent = now.toLocaleDateString("vi-VN",{weekday:"short", day:"2-digit", month:"2-digit", year:"numeric"});
  $("#tickDisplay").textContent = `Tick #${state.currentTick}`;
  const status = getShiftStatus(state.config, now);
  const pill = $("#shiftStatus");
  pill.className = "pill " + (status==="running"?"pill--running":status==="break"?"pill--break":status==="holiday"?"pill--holiday":"pill--idle");
  pill.textContent = status==="running" ? (playing ? "Đang chạy" : "Trong ca (đang dừng)") : status==="break" ? "Đang nghỉ" : status==="holiday" ? "Ngày nghỉ sản xuất" : "Ngoài ca";
  $("#playPauseBtn").textContent = isRealtimeMode() ? "●" : (playing ? "❚❚" : "▶");
}

function cellHtml(car, newestCar, oldestCar){
  if(!car || car.empty) return `<div class="ld-cell"></div>`;
  const color = getLotColor(car.code);
  const classes = ["ld-cell","filled"];
  if(car===newestCar) classes.push("just-entered");
  if(car===oldestCar) classes.push("about-to-exit");
  return `<div class="${classes.join(" ")}" style="background:linear-gradient(180deg, ${color}, ${darken(color,55)})">
    <div class="cell-tip">${escapeHtml(car.code)} <small>${escapeHtml(car.model)} ${escapeHtml(car.spec)} · xe ${car.unitIndex}/${car.totalQty}${car.exitTime ? " · ra " + fmtTime(car.exitTime) : ""}</small></div>
  </div>`;
}
function hArrowSvg(dir){
  const id = "arr"+Math.random().toString(36).slice(2,8);
  const d = dir==="left" ? "M95,13 L8,13" : "M8,13 L95,13";
  return `<svg viewBox="0 0 100 26" preserveAspectRatio="none">
    <defs><marker id="${id}" markerWidth="8" markerHeight="8" refX="4" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="#5089c2"/></marker></defs>
    <path d="${d}" fill="none" stroke="#5089c2" stroke-width="3" marker-end="url(#${id})"/>
  </svg>`;
}
function loopArrowSvg(){
  return `<svg viewBox="0 0 40 300" preserveAspectRatio="none">
    <defs><marker id="loopHead" markerWidth="8" markerHeight="8" refX="4" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="#5089c2"/></marker></defs>
    <path d="M35,40 C5,40 5,260 35,260" fill="none" stroke="#5089c2" stroke-width="3" marker-end="url(#loopHead)"/>
  </svg>`;
}

// Vẽ sơ đồ giống layout gốc: Trim -> Chassis 1 -> (vòng lặp) -> Chassis 2 -> Final.
// Mỗi ô xe được tô theo màu riêng của lot (không còn tô theo zone).
function renderLineDiagram(){
  const positions = getLinePositions(); // idx0 = Trim entry (mới nhất) ... cuối = Final exit (sắp xong)
  const c = state.config;
  const newestCar = positions[0];
  const oldestCar = positions[positions.length-1];

  const trimSlice = positions.slice(0, c.capTrim);
  const chassisSlice = positions.slice(c.capTrim, c.capTrim+c.capChassis);
  const finalSlice = positions.slice(c.capTrim+c.capChassis);
  const half1 = Math.ceil(c.capChassis/2);
  const chassis1Slice = chassisSlice.slice(0, half1);
  const chassis2Slice = chassisSlice.slice(half1);

  // sắp xếp trái->phải theo đúng hướng dòng chảy thực tế trong sơ đồ
  const trimDisplay = trimSlice.slice().reverse();       // trái = sắp sang Chassis 1, phải = mới vào nhất
  const chassis1Display = chassis1Slice.slice().reverse();// trái = sắp sang Chassis 2 (qua vòng lặp), phải = vừa nhận từ Trim
  const chassis2Display = chassis2Slice.slice();          // trái = vừa nhận từ Chassis 1, phải = sắp sang Final
  const finalDisplay = finalSlice.slice();                 // trái = vừa nhận từ Chassis 2, phải = sắp hoàn thành

  const countFilled = arr => arr.filter(x=>x && !x.empty).length;
  const cellsHtml = arr => arr.map((car,i)=>{
    const html = cellHtml(car, newestCar, oldestCar);
    // Ghi mã lot trên đầu xe đầu tiên của mỗi nhóm.
    const first = car && !car.empty && !(arr[i-1] && arr[i-1].code === car.code);
    return first ? html.replace("<div ", `<div data-lot="${escapeHtml(car.code)}" `) : html;
  }).join("");

  const wrap = $("#zoneTracks");
  wrap.innerHTML = `
    <div class="ld-loop">${loopArrowSvg()}</div>

    <div class="ld-box ld-box--chassis1">
      <div class="ld-feed ld-feed--top">↓ ↓</div>
      <div class="ld-box-head"><b>Chassis line: Chassis 1</b><span>${countFilled(chassis1Display)}/${chassis1Display.length} xe</span></div>
      <div class="ld-cells">${cellsHtml(chassis1Display)}</div>
    </div>

    <div class="ld-arrow ld-arrow--tc">${hArrowSvg("left")}</div>

    <div class="ld-box ld-box--trim">
      <div class="ld-feed ld-feed--top">↓ ↓ ↓ ↓</div>
      <div class="ld-box-head"><b>Trim line: Trim 1 – Trim 4</b><span>${countFilled(trimDisplay)}/${trimDisplay.length} xe</span></div>
      <div class="ld-cells">${cellsHtml(trimDisplay)}</div>
    </div>

    <div class="ld-box ld-box--chassis2">
      <div class="ld-box-head"><b>Chassis line: Chassis 2</b><span>${countFilled(chassis2Display)}/${chassis2Display.length} xe</span></div>
      <div class="ld-cells">${cellsHtml(chassis2Display)}</div>
      <div class="ld-feed ld-feed--bottom">↑ ↑</div>
    </div>

    <div class="ld-arrow ld-arrow--cf">${hArrowSvg("right")}</div>

    <div class="ld-box ld-box--final">
      <div class="ld-box-head"><b>Final line: Final 1 – Final 3</b><span>${countFilled(finalDisplay)}/${finalDisplay.length} xe</span></div>
      <div class="ld-cells">${cellsHtml(finalDisplay)}</div>
      <div class="ld-feed ld-feed--bottom">↑ ↑</div>
    </div>
  `;

  // tóm tắt các lot đang hiện diện theo từng chuyền lớn (Trim / Chassis / Final)
  const zones = [
    {name:"Trim", slice:trimSlice},
    {name:"Chassis", slice:chassisSlice},
    {name:"Final", slice:finalSlice}
  ];
  const barWrap = $("#currentLotsBar");
  barWrap.innerHTML = "";
  zones.forEach(zone=>{
    const slice = zone.slice.filter(p=>p && !p.empty);
    const map = new Map(); const seen=[];
    slice.forEach(car=>{
      if(!map.has(car.code)){ map.set(car.code,{code:car.code, model:car.model, spec:car.spec, count:0}); seen.push(car.code); }
      map.get(car.code).count++;
    });
    seen.forEach(code=>{
      const info = map.get(code);
      const chip = document.createElement("div");
      chip.className = "current-lot-chip";
      chip.innerHTML = `<span class="zone-tag">${zone.name}</span><span class="lot-code">${swatch(info.code)}${escapeHtml(info.code)}</span><span class="lot-meta">${escapeHtml(info.model)} ${escapeHtml(info.spec)} · ${info.count} xe</span>`;
      barWrap.appendChild(chip);
    });
  });
  if(!barWrap.children.length){
    barWrap.innerHTML = `<div class="empty-note">Chuyền đang trống — chưa có xe nào vào chuyền.</div>`;
  }
}

function renderNowEntering(){
  const card = $("#nowEnteringCard");
  const log = getActiveEntryLog();
  const last = log[state.currentTick - 1];
  if(!last || last.empty){
    card.innerHTML = `<div class="meta">Chưa có xe vào chuyền tại thời điểm này.</div>`;
    return;
  }
  const pct = Math.round((last.unitIndex/last.totalQty)*100);
  card.innerHTML = `
    <div class="code">${swatch(last.code)}${escapeHtml(last.code)}</div>
    <div class="meta">${escapeHtml(last.model)} ${escapeHtml(last.spec)}</div>
    <div class="meta">Xe thứ ${last.unitIndex} / ${last.totalQty} · vào Trim lúc ${fmtTime(last.entryTime)}</div>
    <div class="progress"><div class="progress-fill" style="width:${pct}%"></div></div>
    <div class="progress-label">${pct}% lot đã vào chuyền</div>
  `;
}

function summarizeByExitToday(entries, predicate){
  const map = new Map();
  for(const e of entries){
    if(e.empty) continue;
    if(!predicate(e)) continue;
    if(!map.has(e.code)) map.set(e.code, {code:e.code, model:e.model, spec:e.spec, count:0, lastExit:e.exitTime});
    const o = map.get(e.code);
    o.count++;
    if(new Date(e.exitTime) > new Date(o.lastExit)) o.lastExit = e.exitTime;
  }
  return Array.from(map.values());
}

const UI_CSS = `
body:not(.sim-open):not(.sim-on) .sim-part{display:none !important}
.notice-bar{position:sticky;top:0;z-index:40;padding:10px 16px;text-align:center;font-weight:700;font-size:18px;background:var(--warn);color:#141414;animation:notice-blink 1.2s ease-in-out infinite}
.notice-bar[hidden]{display:none}
@keyframes notice-blink{50%{background:#d9483b;color:#fff}}
@media (prefers-reduced-motion:reduce){.notice-bar{animation:none}}
body.tv .notice-bar{font-size:30px}
body[data-theme="noel"] .topbar{border-top:5px solid;border-image:repeating-linear-gradient(90deg,#c62f3b 0 24px,#2e8b57 24px 48px) 5;background:linear-gradient(90deg,#3a1518,#12291f)}
body[data-theme="newyear"] .topbar{border-top:5px solid;border-image:linear-gradient(90deg,#f2b705,#d62828,#f2b705) 5;background:linear-gradient(90deg,#7c1113,#a3191c,#7c1113)}
@media (min-width:1100px){body[data-theme="newyear"] .app{padding-left:68px;padding-right:68px}}
.fx-couplet{position:absolute;top:150px;width:58px;min-height:380px;padding:18px 0;display:flex;flex-direction:column;align-items:center;justify-content:space-around;background:#b3161b;border:2px solid #f2c14e;border-radius:4px;color:#ffd86b;font:700 24px/1.6 'Charmonman',cursive;box-shadow:0 4px 12px rgba(0,0,0,.45)}
.fx-couplet--left{left:5px}
.fx-couplet--right{right:5px}
@media (max-width:1099px){.fx-couplet{display:none}}
.fx-branch{position:absolute;bottom:0;line-height:0}
.fx-branch--dao{left:0}
.fx-branch--mai{right:0;transform:scaleX(-1)}
.fx-banhchung{position:absolute;bottom:10px;width:46px;height:46px;border-radius:5px;background:linear-gradient(135deg,#4c8c3a,#24551f);box-shadow:0 3px 8px rgba(0,0,0,.5)}
.fx-banhchung::before,.fx-banhchung::after{content:"";position:absolute;background:#e8d28a}
.fx-banhchung::before{left:0;right:0;top:21px;height:4px}
.fx-banhchung::after{top:0;bottom:0;left:21px;width:4px}
.fx-banhchung--1{left:120px}
.fx-banhchung--2{left:150px;transform:rotate(12deg)}
.fx-lixi{position:absolute;right:130px;bottom:6px;font-size:40px}
.fx-lixi span{display:inline-block}
.fx-lixi span:nth-child(1){transform:rotate(-18deg)}
.fx-lixi span:nth-child(3){transform:rotate(18deg)}
@media (max-width:700px){.fx-branch,.fx-banhchung,.fx-lixi{display:none}}
#themeFx{position:fixed;inset:0;pointer-events:none;overflow:hidden;z-index:30}
#themeFx i{position:absolute;top:-24px;font-style:normal;color:#fff;opacity:.55;animation:theme-fall linear infinite}
@keyframes theme-fall{to{transform:translateY(105vh) rotate(360deg)}}
.fx-lights{position:absolute;top:5px;left:0;right:0;display:flex;justify-content:space-around;border-top:1px solid #56606e}
.fx-lights b{width:9px;height:13px;border-radius:50%;background:#ff5a5f;color:#ff5a5f;animation:fx-twinkle 2s steps(2,end) infinite}
.fx-lights b:nth-child(4n+2){background:#ffd23f;color:#ffd23f}
.fx-lights b:nth-child(4n+3){background:#3ddc84;color:#3ddc84}
.fx-lights b:nth-child(4n){background:#4ea8ff;color:#4ea8ff}
@keyframes fx-twinkle{50%{opacity:.35}}
.fx-corner{position:absolute;font-size:64px;opacity:.9}
.fx-corner--0{left:10px;bottom:8px}
.fx-corner--1{right:14px;bottom:52px}
.fx-corner--0{font-size:96px}
.fx-corner--2{left:112px;bottom:6px;font-size:40px}
.fx-santa{position:absolute;top:64px;left:0;display:flex;font-size:34px;white-space:nowrap;animation:fx-fly 22s linear infinite}
.fx-santa span{display:inline-block;transform:scaleX(-1)}
@keyframes fx-fly{0%{transform:translate(-220px,20px)}50%{transform:translate(50vw,-10px)}100%{transform:translate(105vw,20px)}}
.fx-burst{position:absolute}
.fx-burst u{position:absolute;width:4px;height:14px;border-radius:2px;background:currentColor;opacity:0;animation:fx-boom 3s ease-out infinite}
@keyframes fx-boom{0%{opacity:0;transform:rotate(var(--a)) translateY(0) scale(.3)}10%{opacity:1}70%{opacity:.8}100%{opacity:0;transform:rotate(var(--a)) translateY(-90px) scale(1)}}
@media (max-width:700px){.fx-corner{display:none}}
.fx-art{position:absolute;bottom:0;line-height:0}
.fx-art--left{left:0}
.fx-art--right{right:0}
@media (max-width:1100px){.fx-art svg{width:110px;height:auto}}
@media (max-width:700px){.fx-art{display:none}}
.theme-title{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 12px 0}
.theme-title>svg{flex:0 1 700px;min-width:0;height:auto;overflow:visible}
.title-side{flex:1 1 0;min-width:0;max-width:460px;align-self:flex-start}
.title-side svg{display:block;width:100%;height:150px}
.title-side--right{transform:scaleX(-1)}
@media (max-width:900px){.title-side{display:none}}
body.tv .theme-title>svg{flex-basis:600px}
body[data-theme="noel"]{--bg:#3a0f15;--bg-panel:#24131a;--bg-panel-2:#2c1820;--bg-raised:#3b222b;--hairline:#6b3a45;--text-mid:#d9c3c7;--text-dim:#b49298;
  background:radial-gradient(1100px 600px at 50% -10%,#8c2530 0%,transparent 70%),var(--bg)}
body[data-theme="newyear"]{--bg:#6e0f12;--bg-panel:#2a1310;--bg-panel-2:#341814;--bg-raised:#45211a;--hairline:#8a6423;--text-mid:#ecd5b0;--text-dim:#c4a57a;
  background:radial-gradient(1100px 600px at 50% -10%,#d0391f 0%,transparent 70%),radial-gradient(900px 700px at 50% 110%,#a86a0c 0%,transparent 65%),var(--bg)}
body[data-theme="noel"],body[data-theme="newyear"]{min-height:100vh;height:auto}
#themeFx{contain:strict}
.theme-title>svg{filter:drop-shadow(0 4px 6px rgba(0,0,0,.5));will-change:transform}
body[data-theme="spring"]{--bg:#1f4a35;--bg-panel:#1b2a23;--bg-panel-2:#22342b;--bg-raised:#2c4437;--hairline:#4f7a62;--text-mid:#d8dde8;--text-dim:#aab4c6;min-height:100vh;height:auto;
  background:radial-gradient(1100px 600px at 50% -10%,#e57ba0 0%,transparent 70%),var(--bg)}
body[data-theme="spring"] .topbar{border-top:5px solid #e57ba0;background:linear-gradient(90deg,#1b2a23,#7a2f55,#1b2a23)}
body[data-theme="summer"]{--bg:#0b4a6b;--bg-panel:#10283a;--bg-panel-2:#143246;--bg-raised:#1c425a;--hairline:#2f7597;--text-mid:#d8dde8;--text-dim:#aab4c6;min-height:100vh;height:auto;
  background:radial-gradient(1100px 600px at 50% -10%,#1fb5c9 0%,transparent 70%),var(--bg)}
body[data-theme="summer"] .topbar{border-top:5px solid #1fb5c9;background:linear-gradient(90deg,#10283a,#0d6e8c,#10283a)}
body[data-theme="autumn"]{--bg:#4a2410;--bg-panel:#2a1a12;--bg-panel-2:#342016;--bg-raised:#46291b;--hairline:#8a552c;--text-mid:#d8dde8;--text-dim:#aab4c6;min-height:100vh;height:auto;
  background:radial-gradient(1100px 600px at 50% -10%,#c9661f 0%,transparent 70%),var(--bg)}
body[data-theme="autumn"] .topbar{border-top:5px solid #c9661f;background:linear-gradient(90deg,#2a1a12,#7a3210,#2a1a12)}
body[data-theme="winter"]{--bg:#132c4d;--bg-panel:#172335;--bg-panel-2:#1d2c42;--bg-raised:#273a55;--hairline:#46648c;--text-mid:#d8dde8;--text-dim:#aab4c6;min-height:100vh;height:auto;
  background:radial-gradient(1100px 600px at 50% -10%,#5f93c9 0%,transparent 70%),var(--bg)}
body[data-theme="winter"] .topbar{border-top:5px solid #5f93c9;background:linear-gradient(90deg,#172335,#234a78,#172335)}
body[data-theme="party"]{--bg:#24083d;--bg-panel:#1d1230;--bg-panel-2:#26183e;--bg-raised:#34214f;--hairline:#6a48a0;--text-mid:#d8dde8;--text-dim:#aab4c6;min-height:100vh;height:auto;
  background:radial-gradient(1100px 600px at 50% -10%,#a83bbd 0%,transparent 70%),var(--bg)}
body[data-theme="party"] .topbar{border-top:5px solid #a83bbd;background:linear-gradient(90deg,#1d1230,#4b1466,#1d1230)}
body[data-theme="vn304"]{--bg:#7d0c10;--bg-panel:#2a1012;--bg-panel-2:#341417;--bg-raised:#451b1f;--hairline:#8a6a1f;--text-mid:#e3dde6;--text-dim:#bbb0c0;min-height:100vh;height:auto;
  background:radial-gradient(1100px 600px at 50% -10%,#e0261c 0%,transparent 70%),var(--bg)}
body[data-theme="vn304"] .topbar{border-top:5px solid #8a6a1f;background:linear-gradient(90deg,#2a1012,#b3121a,#2a1012)}
body[data-theme="vn29"]{--bg:#7d0c10;--bg-panel:#2a1012;--bg-panel-2:#341417;--bg-raised:#451b1f;--hairline:#8a6a1f;--text-mid:#e3dde6;--text-dim:#bbb0c0;min-height:100vh;height:auto;
  background:radial-gradient(1100px 600px at 50% -10%,#e0261c 0%,transparent 70%),var(--bg)}
body[data-theme="vn29"] .topbar{border-top:5px solid #8a6a1f;background:linear-gradient(90deg,#2a1012,#b3121a,#2a1012)}
body[data-theme="halloween"]{--bg:#170a26;--bg-panel:#1d1228;--bg-panel-2:#261834;--bg-raised:#342146;--hairline:#8a4f1c;--text-mid:#e3dde6;--text-dim:#bbb0c0;min-height:100vh;height:auto;
  background:radial-gradient(1100px 600px at 50% -10%,#c25a0e 0%,transparent 70%),var(--bg)}
body[data-theme="halloween"] .topbar{border-top:5px solid #8a4f1c;background:linear-gradient(90deg,#1d1228,#3a1456,#1d1228)}
body[data-theme="trungthu"]{--bg:#0c1d45;--bg-panel:#16213d;--bg-panel-2:#1d2a4a;--bg-raised:#283861;--hairline:#7a6a3a;--text-mid:#e3dde6;--text-dim:#bbb0c0;min-height:100vh;height:auto;
  background:radial-gradient(1100px 600px at 50% -10%,#3552a8 0%,transparent 70%),var(--bg)}
body[data-theme="trungthu"] .topbar{border-top:5px solid #7a6a3a;background:linear-gradient(90deg,#16213d,#7a1f1a,#16213d)}
@media (max-width:1100px){.fx-art svg{width:130px;height:auto}}
@media (min-width:1101px){body[data-theme="trungthu"] .fx-art--left svg{width:360px;height:auto}}
body.tv #themeFx{display:none}
@media (prefers-reduced-motion:reduce){#themeFx{display:none}}
.kpi-row{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:12px 16px 0}
.kpi{background:var(--bg-panel);border:1px solid var(--hairline);border-radius:var(--radius-m);padding:8px 14px}
.kpi span{display:block;color:var(--text-dim);font-size:11px;text-transform:uppercase;letter-spacing:.06em}
.kpi b{font:700 24px var(--font-mono);color:var(--text-hi)}
.kpi--in b{color:var(--warn)} .kpi--out b{color:var(--good)}
.kpi-bar{grid-column:1/-1;height:5px;border-radius:3px;background:var(--bg-raised);overflow:hidden}
.kpi-bar i{display:block;height:100%;background:var(--warn);transition:width .6s}
#tvBtn{margin-left:auto}
#tvExit{display:none;position:fixed;right:12px;bottom:12px;z-index:50}
body.tv .timebar, body.tv .topbar-actions, body.tv .panel--queue, body.tv .panel--log{display:none}
body.tv #tvExit{display:block;opacity:.5}
body.tv .kpi b{font-size:56px}
@media (max-width:700px){.kpi-row{grid-template-columns:repeat(2,1fr)}}
`;

function ensureDashboardUI(){
  const main = document.querySelector(".main-grid");
  const timebar = document.querySelector(".timebar");
  if(!main || !main.parentNode || !timebar || $("#kpiRow")?.dataset.ready) return;

  const style = document.createElement("style");
  style.textContent = UI_CSS;
  document.body.appendChild(style);

  const row = document.createElement("section");
  row.id = "kpiRow";
  row.className = "kpi-row";
  row.dataset.ready = "1";
  main.parentNode.insertBefore(row, main);

  const setTv = on => {
    document.body.classList.toggle("tv", on);
    if(on) document.documentElement.requestFullscreen?.().catch(()=>{});
    else if(document.fullscreenElement) document.exitFullscreen();
  };
  const addButton = (id, text, parent, onClick) => {
    const b = document.createElement("button");
    b.id = id; b.type = "button"; b.className = "btn btn--ghost"; b.textContent = text;
    b.addEventListener("click", onClick);
    parent.appendChild(b);
  };
  // Gom nút tua giờ, đặt giờ vào nút "Mô phỏng".
  const parts = [$("#playPauseBtn"), document.querySelector(".speed-select"),
    document.querySelector("[data-jump]")?.closest(".timebar-group"),
    $("#setTimeInput")?.closest(".timebar-group")];
  parts.forEach(el => el && el.classList && el.classList.add("sim-part"));
  addButton("simBtn", "⏱ Mô phỏng ▾", timebar, ()=>document.body.classList.toggle("sim-open"));

  addButton("tvBtn", "🖥 Chế độ TV", timebar, ()=>setTv(true));
  addButton("tvExit", "✕ Thoát TV", document.body, ()=>setTv(false));
  // Nhấn Esc thoát toàn màn hình thì thoát luôn chế độ TV.
  document.addEventListener("fullscreenchange", ()=>{
    if(!document.fullscreenElement) document.body.classList.remove("tv");
  });
}

// Thanh thông báo: admin soạn, mọi máy cùng thấy. Để trống thì ẩn.
function renderNotice(){
  const bar = $("#noticeBar");
  if(!bar || !bar.dataset.ready) return;
  const text = state.notice || "";
  if(bar.textContent !== text) bar.textContent = text;
  bar.hidden = !text;
}

function ensureNoticeUI(){
  const app = document.querySelector(".app");
  const timebar = document.querySelector(".timebar");
  if(!app || !timebar || $("#noticeBar")?.dataset.ready) return;

  const bar = document.createElement("div");
  bar.id = "noticeBar";
  bar.className = "notice-bar";
  bar.dataset.ready = "1";
  bar.setAttribute("role", "alert");
  bar.hidden = true;
  app.insertBefore(bar, app.firstChild);

  if(!canEdit) return;
  const btn = document.createElement("button");
  btn.id = "noticeBtn";
  btn.type = "button";
  btn.className = "btn btn--ghost";
  btn.textContent = "📢 Thông báo";
  btn.addEventListener("click", ()=>{
    const text = prompt("Nội dung thông báo (để trống để tắt):", state.notice || "");
    if(text === null) return;
    state.notice = text.trim().slice(0,200);
    renderNotice();
    saveState();
  });
  timebar.appendChild(btn);
}

// Chủ đề theo dịp. Ngày dạng "MM-DD".
const THEMES = {
  noel:    { icon:"🎄", flake:"❄", from:"12-20", to:"12-26", corners:[], text:"Giáng sinh an lành" },
  newyear: { icon:"🧧", flake:"🌸", text:"Cung chúc tân xuân", corners:[] },
  spring: { icon:"🌸", flake:"", text:"Mùa xuân", corners:[] },
  summer: { icon:"☀️", flake:"", text:"Mùa hạ", corners:[] },
  autumn: { icon:"🍁", flake:"", text:"Mùa thu", corners:[] },
  winter: { icon:"❄️", flake:"", text:"Mùa đông", corners:[] },
  party:  { icon:"🥂", flake:"", text:"Happy New Year", corners:[] },
  vn304:     { icon:"⭐", flake:"", text:"30/4 – 1/5", corners:[] },
  vn29:      { icon:"⭐", flake:"", text:"Quốc khánh 2/9", corners:[] },
  halloween: { icon:"🎃", flake:"", text:"Halloween", corners:[] },
  trungthu:  { icon:"🏮", flake:"", text:"Tết Trung Thu", corners:[] }
};
// Rằm tháng 8 âm lịch.
const TRUNGTHU_DAYS = ["2027-09-15","2028-10-03","2029-09-22","2030-09-12"];
// Mùng 1 Tết âm lịch. Chủ đề hiện từ 7 ngày trước đến 8 ngày sau.
const TET_DAYS = ["2027-02-06","2028-01-26","2029-02-13","2030-02-02"];
let shownTheme = null;

function themeForDate(date){
  const ymd = fmtYMD(date);
  const day = Date.parse(ymd);
  const nearTet = TET_DAYS.some(tet=>{
    const diff = (day - Date.parse(tet)) / 86400000;
    return diff >= -7 && diff <= 8;
  });
  if(nearTet) return "newyear";
  const md = ymd.slice(5);
  if(md >= THEMES.noel.from && md <= THEMES.noel.to) return "noel";
  if(md >= "12-30" || md <= "01-03") return "party";
  if(md >= "04-27" && md <= "05-02") return "vn304";
  if(md >= "08-30" && md <= "09-03") return "vn29";
  if(TRUNGTHU_DAYS.some(d=>{ const diff = (day - Date.parse(d)) / 86400000; return diff >= -5 && diff <= 1; }))
    return "trungthu";
  if(md >= "10-25" && md <= "11-01") return "halloween";
  const month = Number(md.slice(0,2));
  if(month >= 2 && month <= 4) return "spring";
  if(month >= 5 && month <= 7) return "summer";
  if(month >= 8 && month <= 10) return "autumn";
  return "winter";
}

// Cành hoa vẽ bằng SVG (đào hồng, mai vàng).
function blossomBranch(petal, center){
  const flowers = [[20,150,1],[48,122,.8],[40,96,1.1],[78,88,.9],[96,54,1],[70,48,.7],[128,40,.85],[118,76,.7],[150,18,.7]];
  const flower = ([x,y,k]) =>
    `<g transform="translate(${x} ${y}) scale(${k})">` +
    [0,72,144,216,288].map(a=>`<ellipse cy="-8" rx="6" ry="8" fill="${petal}" transform="rotate(${a})"/>`).join("") +
    `<circle r="4" fill="${center}"/></g>`;
  return `<svg viewBox="0 0 170 190" width="170" height="190"><path d="M0 190C30 150 30 120 60 100S110 60 160 12M44 116C30 104 40 98 38 92M84 80C110 84 112 78 122 76M70 92C68 66 66 60 68 46" fill="none" stroke="#7a4a2b" stroke-width="5" stroke-linecap="round"/>${flowers.map(flower).join("")}</svg>`;
}

function addTetDecor(fx){
  // Font thư pháp (có tiếng Việt), chỉ tải khi dùng chủ đề Tết.
  if(!$("#tetFont")?.href){
    const link = document.createElement("link");
    link.id = "tetFont";
    link.rel = "stylesheet";
    link.href = "https://fonts.googleapis.com/css2?family=Charmonman:wght@700&display=swap";
    document.body.appendChild(link);
  }
  const add = (cls, html) => {
    const el = document.createElement("div");
    el.className = cls;
    el.innerHTML = html;
    fx.appendChild(el);
  };
  const couplet = text => text.split(" ").map(w=>`<span>${w}</span>`).join("");
  add("fx-couplet fx-couplet--left", couplet("Cung Chúc Tân Xuân"));
  add("fx-couplet fx-couplet--right", couplet("Vạn Sự Như Ý"));
  add("fx-branch fx-branch--dao", blossomBranch("#ff8fb1","#ffd23f"));
  add("fx-branch fx-branch--mai", blossomBranch("#ffd21f","#c9621a"));
  add("fx-banhchung fx-banhchung--1", "");
  add("fx-banhchung fx-banhchung--2", "");
  add("fx-lixi", "<span>🧧</span><span>🧧</span><span>🧧</span>");
}

// Hình Giáng sinh tự vẽ bằng SVG.
function noelArt(){
  const c = (x,y,r,f) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${f}"/>`;
  const p = (d,f,extra="") => `<path d="${d}" fill="${f}" ${extra}/>`;
  const tier = (top,bottom,half,f) =>
    p(`M100 ${top}L${100+half} ${bottom}q${-half/4} 14 ${-half/2} 0q${-half/4} 14 ${-half/2} 0q${-half/4} 14 ${-half/2} 0q${-half/4} 14 ${-half/2} 0Z`, f);
  const gift = (x,y,w,h,f) =>
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="${f}"/><rect x="${x+w/2-3}" y="${y}" width="6" height="${h}" fill="#ffd45c"/>` +
    p(`M${x+w/2} ${y}q-16 -14 -3 -13zq16 -14 3 -13z`, "#ffd45c");
  const tree = `<svg viewBox="0 0 200 260" width="190" height="247">
    <rect x="88" y="205" width="24" height="34" fill="#7a4a2b"/>
    ${tier(110,208,86,"#2f8f55")}${tier(68,156,68,"#38a564")}${tier(30,104,50,"#43b973")}
    ${p("M100 6l7 15 17 2-12 12 3 17-15-8-15 8 3-17-12-12 17-2Z","#ffd45c")}
    ${[[88,72,"#ff5a5f"],[116,90,"#ffd45c"],[76,128,"#4ea8ff"],[108,140,"#ff5a5f"],[132,146,"#fff"],[58,188,"#ffd45c"],[96,180,"#ff8fb1"],[138,196,"#4ea8ff"]].map(([x,y,f])=>c(x,y,6,f)).join("")}
    ${gift(30,222,38,32,"#d8353f")}${gift(128,228,44,26,"#3b7dd8")}</svg>`;
  const santa = `<g transform="translate(8 8)">
    ${p("M20 160q-4-70 45-72q49 2 45 72Z","#d8353f")}
    <rect x="20" y="128" width="90" height="12" fill="#2b2b2b"/><rect x="56" y="126" width="18" height="16" rx="2" fill="#ffd45c"/>
    ${c(65,66,30,"#f6c7a3")}
    ${p("M35 68q2 52 30 52t30-52q-14 16-30 8q-16 8-30-8Z","#fff")}
    ${p("M34 52Q48 6 84 14q22 6 24 34l-12-2Q92 34 96 52Z","#d8353f")}
    <rect x="32" y="44" width="66" height="13" rx="6" fill="#fff"/>${c(108,50,9,"#fff")}
    ${c(55,66,3,"#2b2b2b")}${c(75,66,3,"#2b2b2b")}${c(65,74,6,"#ef9a8f")}
    ${c(14,112,10,"#2f8f55")}${c(116,112,10,"#2f8f55")}
    ${p("M30 102L14 112M100 102l16 10","none",'stroke="#d8353f" stroke-width="15" stroke-linecap="round"')}</g>`;
  const snowman = `<g transform="translate(140 30)">
    ${c(50,108,40,"#f4f8ff")}${c(50,54,29,"#fff")}
    ${p("M28 76q22 14 44 0l4 12q-26 14-52 0ZM66 84l10 34-14 3-6-34Z","#3b7dd8")}
    <rect x="31" y="6" width="38" height="26" rx="3" fill="#2b2b2b"/><rect x="22" y="28" width="56" height="7" rx="3" fill="#2b2b2b"/><rect x="31" y="22" width="38" height="6" fill="#d8353f"/>
    ${c(40,48,3.5,"#2b2b2b")}${c(60,48,3.5,"#2b2b2b")}${p("M50 54l26 7-26 4Z","#ff8c2b")}
    ${c(50,104,4,"#2b2b2b")}${c(50,120,4,"#2b2b2b")}
    ${p("M16 100L-4 80M2 86l-10 0M84 100l20-22M97 85l11 1","none",'stroke="#7a4a2b" stroke-width="4" stroke-linecap="round"')}</g>`;
  const friends = `<svg viewBox="0 0 260 180" width="250" height="173">
    <ellipse cx="130" cy="176" rx="128" ry="12" fill="#eaf2ff"/>${santa}${snowman}</svg>`;
  return { tree, friends };
}

// Tiêu đề chữ cong ở đầu trang.
const TITLES = {
  noel:    { text:"Merry Christmas",  font:"Pacifico",   fill:"#e0313d", edge:"#fff4e0" },
  newyear: { text:"Chúc Mừng Năm Mới", font:"Charmonman", fill:"#ffd451", edge:"#a8141a" },
  spring: { text:"Xuân Rực Rỡ",     font:"Pacifico", fill:"#ff5c93", edge:"#fff5f8" },
  summer: { text:"Chào Hè Sôi Động", font:"Pacifico", fill:"#ffcf33", edge:"#0b5f8a" },
  autumn: { text:"Thu Dịu Dàng",     font:"Pacifico", fill:"#ff9a2e", edge:"#4a1d0a" },
  winter: { text:"Đông Ấm Áp",       font:"Pacifico", fill:"#bfe4ff", edge:"#123a63" },
  party:  { text:"Happy New Year",   font:"Pacifico", fill:"#ffd76a", edge:"#4b1466" },
  vn304:     { text:"Mừng Ngày 30/4 – 1/5", font:"Pacifico", fill:"#ffe14d", edge:"#b30f14" },
  vn29:      { text:"Mừng Quốc Khánh 2/9",  font:"Pacifico", fill:"#ffe14d", edge:"#b30f14" },
  halloween: { text:"Happy Halloween",      font:"Pacifico", fill:"#ff8a1f", edge:"#1c0a2e" },
  trungthu:  { text:"Vui Tết Trung Thu",    font:"Pacifico", fill:"#ffe58a", edge:"#8a1f14" }
};
// Họa tiết treo hai bên tiêu đề.
function titleSide(key){
  const c=(x,y,r,f)=>`<circle cx="${x}" cy="${y}" r="${r}" fill="${f}"/>`;
  const p=(d,f,e="")=>`<path d="${d}" fill="${f}" ${e}/>`;
  const line=(d,col,w)=>p(d,"none",`stroke="${col}" stroke-width="${w}" stroke-linecap="round"`);
  const petals=(x,y,col,k=1)=>`<g transform="translate(${x} ${y}) scale(${k})">${[0,72,144,216,288].map(a=>`<ellipse cy="-8" rx="6" ry="8" fill="${col}" transform="rotate(${a})"/>`).join("")}${c(0,0,4,"#ffd23f")}</g>`;
  const leaf=(x,y,col,a)=>`<path transform="translate(${x} ${y}) rotate(${a})" d="M0-16L4-6L13-9L9 0L15 4L5 6L1 15L-3 6L-15 4L-9 0L-13-9L-4-6Z" fill="${col}"/>`;
  const star=(x,y,col)=>p(`M${x} ${y-12}l4 8 9 1-7 6 2 9-8-5-8 5 2-9-7-6 9-1Z`,col);
  const flake=(x,y,r)=>[0,60,120].map(a=>`<path d="M${x-r} ${y}h${2*r}M${x+r*.55} ${y-4}l4 4-4 4M${x-r*.55} ${y-4}l-4 4 4 4" stroke="#dff1ff" stroke-width="2.5" fill="none" transform="rotate(${a} ${x} ${y})"/>`).join("");
  const lantern=(x,y)=>`<ellipse cx="${x}" cy="${y+22}" rx="21" ry="18" fill="#e3262d"/><ellipse cx="${x}" cy="${y+22}" rx="9" ry="18" fill="none" stroke="#ffcf5a" stroke-width="1.5"/><rect x="${x-11}" y="${y}" width="22" height="6" rx="2" fill="#f2c14e"/><rect x="${x-11}" y="${y+38}" width="22" height="6" rx="2" fill="#f2c14e"/>${line(`M${x-5} ${y+44}v14M${x} ${y+44}v18M${x+5} ${y+44}v14`,"#f2c14e",2)}`;
  const bauble=(x,y,col)=>`<rect x="${x-5}" y="${y}" width="10" height="7" fill="#f2c14e"/>${c(x,y+21,15,col)}${c(x-5,y+16,4,"#ffffff99")}`;

  // Dây treo võng xuống, mỗi điểm treo một vật.
  const at=[[34,30],[94,42],[156,44],[218,37],[272,24]];
  const hang=(i,item,len)=>{const [x,y]=at[i];return line(`M${x} ${y}v${len}`,"#e9d9a8",1.5)+item(x,y+len);};
  const string=col=>line("M0 8Q150 72 300 10",col,4);
  const flags=cols=>string("#eee")+at.map(([x,y],i)=>p(`M${x-17} ${y-3}h34L${x} ${y+34}Z`,cols[i%cols.length])).join("");

  const art={
    newyear:()=>string("#7a4a2b")+[0,2,4].map((i,n)=>hang(i,lantern,n===1?14:6)).join("")+[[64,34],[124,46],[188,44],[246,32],[292,14]].map(([x,y],i)=>petals(x,y,i%2?"#ffd21f":"#ff8fb1")).join(""),
    noel:()=>string("#2f8f55")+[[20,22],[60,34],[118,44],[182,43],[240,32],[284,18]].map(([x,y])=>leaf(x,y,"#2f8f55",x)).join("")+["#e0313d","#f2c14e","#3b7dd8","#e0313d","#2fa86a"].map((col,i)=>hang(i,(x,y)=>bauble(x,y,col),i%2?26:12)).join(""),
    spring:()=>string("#7a4a2b")+[[30,28],[88,44],[150,46],[214,38],[272,24]].map(([x,y],i)=>petals(x,y,["#ff8fb1","#ffd0de","#ff6b9a"][i%3],1.4)).join("")+[1,3].map(i=>hang(i,(x,y)=>petals(x,y,"#ffb7d0"),30)).join(""),
    summer:()=>flags(["#ff5a5f","#ffd23f","#2fc4d8","#3ddc84"])+c(130,96,16,"#ffd23f")+line("M20 100q18-12 36 0t36 0M180 92q18-12 36 0t36 0","#6fd6ee",4),
    autumn:()=>string("#6b3f23")+["#e8791f","#d94f1e","#f2a51f","#c93a1a","#e8791f"].map((col,i)=>leaf(at[i][0],at[i][1],col,i*37)+hang(i,(x,y)=>leaf(x,y,col,i*71),18+(i%3)*16)).join(""),
    winter:()=>string("#dff1ff")+[0,1,2,3,4].map(i=>hang(i,(x,y)=>flake(x,y+12,i%2?11:15),10+(i%3)*14)).join(""),
    party:()=>flags(["#ff5a8a","#ffd23f","#4ea8ff","#d77bff"])+[[50,84],[120,100],[196,92],[258,76]].map(([x,y],i)=>star(x,y,i%2?"#ffd76a":"#ff8fb1")).join("")
  };
  art.vn304=art.vn29=()=>flags(["#da251d"])+at.map(([x,y])=>star(x,y+11,"#ffde00")).join("")+[[62,82],[186,88]].map(([x,y])=>star(x,y,"#ffde00")).join("");
  const bat=(x,y)=>p(`M${x} ${y}q8-10 14 0q4-4 8 0q3-4 8 0q5-9 16-2q-13 0-14 9q-8-6-14 0q-1-9-4-7q-3-2-4 7q-6-6-14 0q-1-9-14-9q11-7 16 2Z`,"#0d0614");
  art.halloween=()=>string("#d9d2e6")+[0,2,4].map(i=>hang(i,(x,y)=>`<ellipse cx="${x}" cy="${y+14}" rx="19" ry="15" fill="#ee7d1b"/>`+p(`M${x-9} ${y+10}l4-6 4 6ZM${x+1} ${y+10}l4-6 4 6ZM${x-10} ${y+18}q10 10 20 0Z`,"#2a1204"),10)).join("")+bat(84,70)+bat(196,84);
  art.trungthu=()=>string("#7a4a2b")+[0,2,4].map(i=>hang(i,(x,y)=>p(`M${x} ${y}l7 17h18l-14 11 6 18-17-11-17 11 6-18-14-11h18Z`,"#e3262d",'stroke="#ffd23f" stroke-width="2"'),8)).join("")+[1,3].map(i=>hang(i,lantern,20)).join("");
  return art[key] ? `<svg viewBox="0 0 300 130" preserveAspectRatio="xMidYMin meet">${art[key]()}</svg>` : "";
}

function renderTitle(key){
  $("#themeTitle")?.remove?.();
  const info = TITLES[key];
  const top = document.querySelector(".topbar");
  if(!info || !top || !top.parentNode) return;

  if(!$("#titleFont")?.href){
    const link = document.createElement("link");
    link.id = "titleFont";
    link.rel = "stylesheet";
    link.href = "https://fonts.googleapis.com/css2?family=Pacifico&family=Charmonman:wght@700&display=swap";
    document.body.appendChild(link);
  }
  // Lá và quả trang trí hai bên chữ.
  const sprig = (x,flip) => key === "noel"
    ? `<g transform="translate(${x} 92) scale(${flip} 1)"><path d="M0 0q-18-26-46-12q14 6 10 14q14-2 12 10q14-6 24-12ZM0 0q6-30 34-30q-6 12 2 16q-12 4-8 16q-14 0-28-2Z" fill="#2f8f55"/><circle cx="-4" cy="0" r="7" fill="#d8353f"/><circle cx="8" cy="3" r="7" fill="#e8464f"/><circle cx="1" cy="11" r="7" fill="#c42a34"/></g>`
    : `<text x="${x}" y="106" text-anchor="middle" font-size="36">${THEMES[key].icon}</text>`;

  const box = document.createElement("div");
  box.id = "themeTitle";
  box.className = "theme-title";
  box.innerHTML = `<svg viewBox="0 0 800 136" role="img" aria-label="${info.text}">
    <path id="titleArc" d="M110 122Q400 30 690 122" fill="none"/>
    <text font-family="'${info.font}',cursive" font-size="60" font-weight="${key === "noel" ? 400 : 700}" text-anchor="middle"
      fill="${info.fill}" stroke="${info.edge}" stroke-width="9" stroke-linejoin="round" paint-order="stroke">
      <textPath href="#titleArc" startOffset="50%">${info.text}</textPath></text>
    ${sprig(78,1)}${sprig(722,-1)}</svg>`;
  const side = titleSide(key);
  box.innerHTML =
    `<div class="title-side">${side}</div>` + box.innerHTML +
    `<div class="title-side title-side--right">${side}</div>`;
  top.parentNode.insertBefore(box, top);
}

/*
  Mọi chuyển động vẽ trên 1 canvas, 30 khung/giây. Hình được vẽ sẵn
  một lần (sprite) rồi chỉ dán lại, nên nhiều hạt vẫn nhẹ.
*/
function startThemeCanvas(fx, key){
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext && canvas.getContext("2d");
  if(!ctx || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
  fx.appendChild(canvas);

  const sprite = (size, draw) => {
    const c = document.createElement("canvas");
    c.width = c.height = size;
    draw(c.getContext("2d"), size);
    return c;
  };
  const emoji = (icon, size) => sprite(size + 8, (g,n) => {
    g.font = `${size}px sans-serif`;
    g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(icon, n/2, n/2);
  });
  const glow = color => sprite(32, g => {
    const r = g.createRadialGradient(16,16,0,16,16,16);
    r.addColorStop(0,"#fff"); r.addColorStop(.25,color); r.addColorStop(1,"rgba(0,0,0,0)");
    g.fillStyle = r; g.fillRect(0,0,32,32);
  });
  const colors = ["#ff5a5f","#ffd23f","#3ddc84","#4ea8ff","#d77bff","#ff9f43"];
  const glows = colors.map(glow);
  const noel = key === "noel";
  const rnd = (a,b) => a + Math.random()*(b-a);
  // Hình từng loại hạt, mỗi loại vẽ sẵn một lần.
  const shape = (color, draw) => sprite(32, g => { g.fillStyle = color; g.translate(16,16); draw(g); });
  const oval = (rx,ry) => g => { g.beginPath(); g.ellipse(0,0,rx,ry,0,0,Math.PI*2); g.fill(); };
  const leaf = g => { g.beginPath(); [[0,-15],[4,-6],[13,-9],[9,0],[15,4],[5,6],[1,15],[-3,6],[-15,4],[-9,0],[-13,-9],[-4,-6]].forEach(([x,y],i)=> i ? g.lineTo(x,y) : g.moveTo(x,y)); g.fill(); };
  const bubble = sprite(32, g => { g.strokeStyle = "rgba(220,245,255,.9)"; g.lineWidth = 2; g.beginPath(); g.arc(16,16,13,0,Math.PI*2); g.stroke(); g.fillStyle = "#fff"; g.beginPath(); g.arc(11,11,3,0,Math.PI*2); g.fill(); });
  const snow = glow("#dfeeff");
  const starPath = g => { g.beginPath(); for(let i=0;i<10;i++){ const a=i*Math.PI/5-Math.PI/2, r=i%2?6:15; g.lineTo(Math.cos(a)*r, Math.sin(a)*r); } g.fill(); };
  const batPath = g => { g.beginPath(); [[0,-5],[3,-9],[4,-4],[15,-8],[12,0],[15,5],[7,2],[4,7],[0,3],[-4,7],[-7,2],[-15,5],[-12,0],[-15,-8],[-4,-4],[-3,-9]].forEach(([x,y])=>g.lineTo(x,y)); g.fill(); };
  // [hình, số hạt, cỡ nhỏ, cỡ lớn, tốc độ (âm = bay lên), xoay]
  const KIND = {
    noel:    [[snow], 70, 5, 15, .06, false],
    newyear: [[emoji("🌸",22)], 28, 12, 24, .06, false],
    spring:  [["#ff9fc0","#ffc9dc","#ff7fa8"].map(c=>shape(c,oval(14,8))), 45, 9, 18, .06, true],
    summer:  [[bubble], 35, 8, 26, -.07, false],
    autumn:  [["#e8791f","#d94f1e","#f2a51f","#c93a1a"].map(c=>shape(c,leaf)), 36, 16, 30, .08, true],
    winter:  [[snow], 110, 4, 16, .1, false],
    party:   [colors.map(c=>shape(c,g=>g.fillRect(-13,-6,26,12))), 70, 8, 15, .11, true]
    ,vn304:    [[shape("#ffde00",g=>starPath(g))], 30, 10, 22, .06, true]
    ,vn29:     [[shape("#ffde00",g=>starPath(g))], 30, 10, 22, .06, true]
    ,halloween:[[shape("#12081c",g=>batPath(g))], 18, 24, 44, -.04, false]
    ,trungthu: [[emoji("🏮",22)], 16, 20, 38, -.035, false]
  }[key] || [[snow], 30, 5, 12, .06, false];
  const [images, count, small, big, speed, spin] = KIND;
  const flakes = Array.from({length:count}, (_,i) =>
    ({x:Math.random(), y:Math.random(), v:speed*rnd(.5,1.5), size:rnd(small,big), phase:rnd(0,6), img:images[i % images.length]}));
  const santa = noel ? ["🦌","🦌","🦌","🛷","🎅"].map(i=>emoji(i,34)) : [];
  let sparks = [], nextBoom = 0, last = 0;

  const frame = ts => {
    if(!canvas.isConnected) return;
    requestAnimationFrame(frame);
    if(ts - last < 33) return;
    const dt = Math.min(.1, (ts - (last || ts)) / 1000);
    last = ts;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if(!w || !h) return;
    if(canvas.width !== w || canvas.height !== h){ canvas.width = w; canvas.height = h; }
    ctx.clearRect(0,0,w,h);
    const t = ts / 1000;

    ctx.globalAlpha = .8;
    flakes.forEach(f=>{
      f.y = (f.y + f.v*dt + 1) % 1;
      const x = f.x*w + Math.sin(t + f.phase)*22 + (key === "winter" ? Math.sin(t*.4)*40 : 0);
      const y = f.y*(h + 40) - 20;
      if(!spin){ ctx.drawImage(f.img, x, y, f.size, f.size); return; }
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(t*1.5 + f.phase);
      ctx.scale(1, .35 + .65*Math.abs(Math.cos(t*2 + f.phase)));
      ctx.drawImage(f.img, -f.size/2, -f.size/2, f.size, f.size);
      ctx.restore();
    });

    if(noel){
      // Dây đèn nhấp nháy.
      ctx.globalAlpha = 1;
      ctx.strokeStyle = "#56606e";
      ctx.beginPath(); ctx.moveTo(0,7); ctx.lineTo(w,7); ctx.stroke();
      for(let x=18, i=0; x<w; x+=44, i++){
        ctx.globalAlpha = .55 + .45*Math.sin(t*3 + i*1.6);
        ctx.drawImage(glows[i%4], x-13, 1, 26, 26);
      }
      // Ông già Noel và xe tuần lộc.
      ctx.globalAlpha = 1;
      const sx = (t % 22) / 22 * (w + 500) - 250;
      const sy = 78 + Math.sin(t*1.4)*14;
      santa.forEach((img,i)=>{
        ctx.save();
        ctx.translate(sx - i*38, sy + Math.sin(t*4 - i)*3);
        ctx.scale(-1,1);
        ctx.drawImage(img, -img.width/2, 0);
        ctx.restore();
      });
    }else if(["newyear","party","vn304","vn29"].includes(key)){
      if(t > nextBoom){
        nextBoom = t + rnd(.5,1.1);
        const x = rnd(.08,.92)*w, y = rnd(.08,.45)*h;
        const c = Math.floor(rnd(0,colors.length));
        for(let i=0;i<40;i++){
          const a = i/40*Math.PI*2, v = rnd(60,150);
          sparks.push({x, y, vx:Math.cos(a)*v, vy:Math.sin(a)*v, life:1, c});
        }
      }
      sparks = sparks.filter(p => (p.life -= dt*.6) > 0);
      sparks.forEach(p=>{
        p.vy += 55*dt; p.vx *= .98; p.vy *= .98;
        p.x += p.vx*dt; p.y += p.vy*dt;
        ctx.globalAlpha = p.life;
        ctx.drawImage(glows[p.c], p.x-7, p.y-7, 14, 14);
      });
    }
    ctx.globalAlpha = 1;
  };
  requestAnimationFrame(frame);
}

// ===== Tranh góc cho 4 mùa và tiệc năm mới =====
function seasonArt(key){
  const c=(x,y,r,f)=>`<circle cx="${x}" cy="${y}" r="${r}" fill="${f}"/>`;
  const p=(d,f,e="")=>`<path d="${d}" fill="${f}" ${e}/>`;
  const line=(d,col,w)=>p(d,"none",`stroke="${col}" stroke-width="${w}" stroke-linecap="round"`);
  const svg=body=>`<svg viewBox="0 0 220 220" width="220" height="220">${body}</svg>`;
  const ground=col=>p("M0 220V196Q60 176 120 194T220 190V220Z",col);
  const flower=(x,y,col)=>line(`M${x} ${y}v26`,"#3d8b47",3)+[0,72,144,216,288].map(a=>`<ellipse cx="${x}" cy="${y-7}" rx="5" ry="8" fill="${col}" transform="rotate(${a} ${x} ${y})"/>`).join("")+c(x,y,4,"#ffd23f");
  const butterfly=(x,y,col)=>`<g transform="translate(${x} ${y})">${p("M0 0C-26-28-34 0-4 4C-30 12-10 30 0 8C10 30 30 12 4 4C34 0 26-28 0 0Z",col)}${line("M0 0v12","#333",3)}</g>`;
  const crown=(list)=>list.map(([x,y,r,f])=>c(x,y,r,f)).join("");
  const pine=(x,y,k)=>`<g transform="translate(${x} ${y}) scale(${k})">${p("M-6 0h12v18h-12Z","#6b4330")}${p("M0-110L34-58H16L46-12H26L56 4H-56L-26-12H-46L-16-58H-34Z","#2f6f5e")}${p("M0-110L20-80Q0-70-20-80ZM-30-30Q0-16 30-30L36-22Q0-6-36-22Z","#f4f9ff")}</g>`;
  const balloon=(x,y,col)=>line(`M${x} ${y+26}q-10 30 4 66`,"#ddd",1.5)+`<ellipse cx="${x}" cy="${y}" rx="22" ry="28" fill="${col}"/>`+`<ellipse cx="${x-8}" cy="${y-10}" rx="5" ry="9" fill="#fff" opacity=".45"/>`;
  const glass=(x,y,a)=>`<g transform="translate(${x} ${y}) rotate(${a})">${p("M-18-50H18Q18-12 0-10Q-18-12-18-50Z","#ffffff",'opacity=".25"')}${p("M-16-34H16Q14-13 0-12Q-14-13-16-34Z","#a5123a")}${line("M0-10V26M-14 28H14","#e8eef7",3)}${line("M-18-50H18","#e8eef7",2)}</g>`;
  const art={
    spring:[
      ground("#4fa85a")+line("M40 200C50 140 40 120 70 90M55 140L20 110M60 115l45-20","#7a4a2b",9)+crown([[70,70,34,"#ff9fc0"],[36,96,28,"#ffb7d0"],[110,86,27,"#ff86af"],[86,48,24,"#ffc9dc"],[20,112,18,"#ff9fc0"]])+flower(130,182,"#ff6b8b")+flower(165,188,"#fff")+butterfly(150,80,"#ffb02e"),
      ground("#4fa85a")+flower(60,170,"#ff5a5f")+flower(98,182,"#d77bff")+flower(138,160,"#fff")+flower(178,176,"#ff8fb1")+butterfly(90,110,"#4ea8ff")+butterfly(175,100,"#ff6fae")],
    summer:[
      ground("#e8c27a")+line("M50 196C62 140 56 100 82 64","#9a6a3a",13)+["q-60-20-78 30","q-30-55-80-34","q10-55 58-52","q50-20 68 26","q10 20 0 62"].map(q=>p(`M82 64${q}q20-40 ${q.startsWith("q-")?"60-40":"-30-40"}Z`,"#2fa05a")).join("")+c(76,72,9,"#7a4a2b")+c(94,70,9,"#7a4a2b"),
      c(150,48,30,"#ffd23f")+[0,45,90,135,180,225,270,315].map(a=>`<path d="M150 6v-6M150 10v-9" stroke="#ffd23f" stroke-width="6" stroke-linecap="round" transform="rotate(${a} 150 48)"/>`).join("")+line("M96 204L112 112","#eee",5)+p("M50 112Q112 46 178 120Q158 104 142 116Q128 100 112 114Q96 98 82 112Q68 100 50 112Z","#ff5a5f")+p("M0 220V190q28-18 56 0t56 0t56 0t52 0V220Z","#2f9fd8")+c(180,176,18,"#fff")+p("M162 176q18-10 36 0q-18 10-36 0Z","#ff5a5f")],
    autumn:[
      ground("#a8641f")+line("M70 200V100M70 140L34 108M70 124l40-30","#6b3f23",12)+crown([[70,66,40,"#e8791f"],[34,96,30,"#d94f1e"],[112,88,32,"#f2a51f"],[92,46,26,"#c93a1a"],[44,56,24,"#f2a51f"]])+[[140,150],[120,120],[166,186]].map(([x,y])=>p(`M${x} ${y}q14-14 22 0q-8 14-22 0Z`,"#e8791f")).join(""),
      ground("#a8641f")+[[80,178,30],[140,186,22],[180,192,16]].map(([x,y,r])=>`<ellipse cx="${x}" cy="${y}" rx="${r*1.25}" ry="${r}" fill="#ee7d1b"/><ellipse cx="${x}" cy="${y}" rx="${r*.55}" ry="${r}" fill="#ff9a2e"/>`+line(`M${x} ${y-r}q2-12 12-14`,"#4d7a2a",5)).join("")+line("M36 200q-6-60 6-100M44 200q10-50 30-80","#c9953a",4)+c(42,96,9,"#8b5a1e")+c(76,116,9,"#8b5a1e")],
    winter:[
      ground("#eef6ff")+pine(62,184,1.25)+pine(150,188,.8),
      ground("#eef6ff")+p("M70 196V124h96v72Z","#8b5a3c")+p("M56 130L118 76L180 130Z","#b33a3a")+p("M56 130L118 76L180 130l-10 2L118 90L66 132Z","#fff")+p("M84 140h26v24H84ZM128 140h26v24h-26Z","#ffd66b")+p("M106 196v-28h24v28Z","#4d2f20")+p("M142 80h14v30h-14Z","#6b4330")+crown([[152,64,9,"#dfe8f2"],[166,46,12,"#dfe8f2"],[186,30,15,"#dfe8f2"]])+pine(32,196,.55)],
    party:[
      balloon(40,50,"#ff5a8a")+balloon(92,34,"#ffd23f")+balloon(138,66,"#4ea8ff")+p("M36 220V140q0-14 12-24V84h20v32q12 10 12 24v80Z","#1f5c3a")+p("M48 84h20v20H48Z","#e8c15a")+p("M38 156h40v32H38Z","#f5ecd2")+c(58,172,8,"#a5123a")+p("M120 220v-40h56v40Z","#8e44ec")+p("M144 180h8v40h-8Z","#ffd23f"),
      balloon(178,44,"#3ddc84")+balloon(124,30,"#d77bff")+glass(86,180,14)+glass(132,180,-14)+p("M109 112l5 12 13 1-10 9 3 13-11-7-11 7 3-13-10-9 13-1Z","#ffd23f")]
  };
  const flag=(x,y,k)=>`<g transform="translate(${x} ${y}) scale(${k})">${line("M0 0V150","#e8d9a8",5)+p("M3 2Q30-12 55 2T108 2V66Q82 80 55 66T3 66Z","#da251d")+p("M55 14l6 18h19l-15 11 6 18-16-11-16 11 6-18-15-11h19Z","#ffde00")}</g>`;
  const lotus=(x,y,k)=>`<g transform="translate(${x} ${y}) scale(${k})"><ellipse cx="0" cy="14" rx="40" ry="10" fill="#2f8f55"/>${[-60,-30,30,60,0].map(a=>`<path d="M0 10Q-16-14 0-34Q16-14 0 10Z" fill="${a?"#ff8fb1":"#ffb7cd"}" transform="rotate(${a} 0 10)"/>`).join("")}</g>`;
  const pumpkin=(x,y,r)=>`<ellipse cx="${x}" cy="${y}" rx="${r*1.25}" ry="${r}" fill="#ee7d1b"/><ellipse cx="${x}" cy="${y}" rx="${r*.6}" ry="${r}" fill="#ff9a2e"/>`+line(`M${x} ${y-r}q2-10 10-12`,"#4d7a2a",5)+p(`M${x-r*.7} ${y-r*.2}l${r*.25}-${r*.35} ${r*.25} ${r*.35}ZM${x+r*.2} ${y-r*.2}l${r*.25}-${r*.35} ${r*.25} ${r*.35}ZM${x-r*.7} ${y+r*.2}q${r*.7} ${r*.8} ${r*1.4} 0l-${r*.35} ${r*.1}-${r*.35}-${r*.1}-${r*.35} ${r*.1}Z`,"#2a1204");
  const star5=(x,y,R)=>"M"+[...Array(10)].map((_,i)=>{const a=i*Math.PI/5-Math.PI/2,r=i%2?R*.42:R;return `${x+Math.cos(a)*r} ${y+Math.sin(a)*r}`}).join("L")+"Z";
  const starLamp=(x,y,R)=>line(`M${x} ${y}L${x-18} 218`,"#b98a52",4)+`<circle cx="${x}" cy="${y}" r="${R+4}" fill="none" stroke="#ffd23f" stroke-width="4"/>`+p(star5(x,y,R),"#e3262d",'stroke="#ffd23f" stroke-width="3"')+c(x,y,R*.22,"#ffe58a");
  const rabbit=`<g transform="translate(112 160)"><ellipse cx="0" cy="26" rx="24" ry="28" fill="#fff"/><ellipse cx="-9" cy="-34" rx="7" ry="22" fill="#fff"/><ellipse cx="10" cy="-34" rx="7" ry="22" fill="#fff"/><ellipse cx="-9" cy="-34" rx="3" ry="15" fill="#ffb7cd"/><ellipse cx="10" cy="-34" rx="3" ry="15" fill="#ffb7cd"/>${c(0,-6,19,"#fff")+c(-7,-9,2.5,"#333")+c(7,-9,2.5,"#333")+c(0,-2,3,"#ff8fb1")}</g>`;
  const cake=(x,y)=>`<ellipse cx="${x}" cy="${y}" rx="28" ry="17" fill="#b8691f"/><ellipse cx="${x}" cy="${y-6}" rx="28" ry="15" fill="#e09a3c"/><ellipse cx="${x}" cy="${y-6}" rx="17" ry="8" fill="none" stroke="#a85d18" stroke-width="3"/>`;
  art.vn304=art.vn29=[ground("#2f8f55")+flag(34,50,1.25)+lotus(160,192,.8),
    ground("#2f8f55")+flag(100,64,1)+lotus(56,180,1.1)+lotus(132,196,.8)+line("M30 60q18-18 34 0q16-18 34 0","#fff",5)];
  art.halloween=[ground("#2a1a35")+line("M50 200V70M50 120L18 84M50 100l40-36M50 80L34 40","#14091c",11)+pumpkin(112,176,30)+pumpkin(172,192,19),
    c(150,62,42,"#ffe9a0")+p("M40 60q14-16 24 0q8-8 14 0q6-8 14 0q10-16 24 0q-22-4-24 14q-14-10-28 0q-2-18-24-14Z","#14091c")+ground("#2a1a35")+p("M54 200v-70q28-36 56 0v70l-10-12-9 12-9-12-9 12-9-12Z","#f4f4ff")+c(72,128,5,"#222")+c(94,128,5,"#222")+pumpkin(160,180,28)];
  art.trungthu=[ground("#1f5c4a")+starLamp(76,88,38)+cake(146,194)+cake(192,204),
    c(112,86,74,"#ffe58a")+c(84,62,13,"#f5d46a")+c(140,104,18,"#f5d46a")+ground("#1f5c4a")+rabbit+starLamp(184,120,22)];
  const lantern=(x,y)=>`<ellipse cx="${x}" cy="${y+22}" rx="21" ry="18" fill="#e3262d"/><ellipse cx="${x}" cy="${y+22}" rx="9" ry="18" fill="none" stroke="#ffcf5a" stroke-width="1.5"/><rect x="${x-11}" y="${y}" width="22" height="6" rx="2" fill="#f2c14e"/><rect x="${x-11}" y="${y+38}" width="22" height="6" rx="2" fill="#f2c14e"/>${line(`M${x-5} ${y+44}v14M${x} ${y+44}v18M${x+5} ${y+44}v14`,"#f2c14e",2)}`;
  // ----- Hình góc lớn cho ngày lễ -----
  const big=body=>`<svg viewBox="0 0 320 290" width="300" height="272">${body}</svg>`;
  const kid=(x,y,shirt,pants)=>line(`M${x-9} ${y+44}l-6 30M${x+9} ${y+44}l6 30`,pants,10)+p(`M${x-18} ${y+48}q0-36 18-36t18 36Z`,shirt)+line(`M${x-13} ${y+22}l-16 14M${x+13} ${y+22}l16 14`,shirt,8)+c(x,y,18,"#f6c7a3")+c(x-6,y-1,2.5,"#333")+c(x+6,y-1,2.5,"#333")+line(`M${x-6} ${y+7}q6 6 12 0`,"#a4442f",2.5)+p(`M${x-18} ${y-3}q2-24 20-22q18 2 16 20q-18-12-36 2Z`,"#2b1a12");
  // Quốc kỳ cắm từ góc màn hình, nghiêng 45 độ.
  const corner=`<g transform="translate(0 290) rotate(20)">${line("M0 0V-286","#e8c96a",9)+c(0,-292,10,"#ffd23f")}<g transform="translate(5 -280)">${p("M0 0Q40-16 75 0T150 0V96Q112 112 75 96T0 96Z","#da251d")+p(star5(75,48,30),"#ffde00")}</g></g>`;
  const vn=big(corner+lotus(150,268,1.1)+lotus(230,278,.75));
  art.vn304=art.vn29=[vn,`<svg viewBox="0 0 320 290" width="300" height="272"><g transform="translate(320 0) scale(-1 1)">${corner+lotus(150,268,1.1)+lotus(230,278,.75)}</g></svg>`];
  // Múa lân và rước đèn.
  const lion=`<g transform="translate(118 138)">${p("M-74 34q-6-66 40-84q34-14 68 0q46 18 40 84q-24 30-74 30t-74-30Z","#e3262d")}${[-62,-42,-20,2,24,46,64].map((x,i)=>c(x,-30+Math.abs(i-3)*9,11,"#fff")).join("")+line("M0-52v-24","#ffd23f",7)+c(0,-80,10,"#3ddc84")+c(-27,-6,21,"#fff")+c(27,-6,21,"#fff")+c(-24,-4,10,"#222")+c(24,-4,10,"#222")+c(0,18,13,"#ffd23f")+p("M-48 36q48 40 96 0q-48 12-96 0Z","#5a0d0d")+line("M-44 38q44 12 88 0","#fff",6)}</g>`;
  const drum=`<ellipse cx="262" cy="232" rx="30" ry="9" fill="#f5e3bd"/>`+p("M232 232v30q30 16 60 0v-30q-30 16-60 0Z","#c0272d")+line("M236 244l12 18 14-14 14 14 12-18","#ffd23f",3);
  art.trungthu=[
    big(ground("#1f5c4a").replace("M0 220V196","M0 290V266").replace("T220 190V220","T320 262V290")+line("M84 214l-6 66M150 214l6 66","#ffb02e",16)+p("M52 186q66 46 132 0l-12 46q-54 30-108 0Z","#ffb02e")+lion+starLamp(268,96,26)),
    big(p("M0 290V268Q90 250 180 268T320 264V290Z","#1f5c4a")+kid(78,170,"#3b7dd8","#22344f")+line("M106 206L128 120","#b98a52",4)+p(star5(130,112,26),"#e3262d",'stroke="#ffd23f" stroke-width="3"')+kid(188,184,"#ff5a8a","#4a2244")+lantern(218,206)+drum+cake(130,272))];
  // Hóa trang Halloween.
  const hGround=p("M0 290V264Q90 246 180 266T320 260V290Z","#2a1a35");
  art.halloween=[
    big(hGround+line("M40 280V110M40 190L8 150M40 160l44-40","#14091c",12)+kid(132,166,"#6a2c91","#14091c")+p("M96 154h72l-20-8-10-62-22 58Z","#14091c")+p("M113 140h37l1 8h-40Z","#ff8a1f")+line("M160 200L196 244","#b98a52",5)+p("M190 236l30 18-14 20-26-28Z","#c9953a")+pumpkin(246,252,32)+pumpkin(70,264,20)),
    big(hGround+p("M36 262v-100q34-44 68 0v100l-12-14-11 14-11-14-11 14-11-14Z","#f4f4ff")+c(58,162,6,"#222")+c(84,162,6,"#222")+c(70,184,8,"#222")+kid(176,172,"#ee7d1b","#2b1a12")+pumpkin(176,212,30)+pumpkin(262,250,34)+p("M226 70q14-16 24 0q8-8 14 0q6-8 14 0q10-16 24 0q-22-4-24 14q-14-10-28 0q-2-18-24-14Z","#14091c"))];
  const lionDance=(()=>{
    const R="#d7261e",G="#ffc22e",O="#f57c17",W="#fff8ea";
    const e=(x,y,rx,ry,f,x2="")=>`<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${f}" ${x2}/>`;
    // Chân người múa: quần đỏ, gấu vàng, giày đen.
    const leg=(d,x,y)=>line(d,R,22)+line(`M${x-7} ${y-9}h16`,G,7)+e(x+6,y+2,16,8,"#2a1612");
    const legs=leg("M70 205L48 240L40 276",40,278)+leg("M112 210L128 244L122 278",122,280)+leg("M212 222L200 250L204 280",204,282)+leg("M262 222L288 240L284 270",284,272);
    // Thân lân: ba lớp vảy.
    const body=p("M18 190Q10 120 70 112Q108 66 156 108Q196 96 214 140L220 214Q150 236 18 190Z",R)+
      [[O,0],[G,13]].map(([col,d])=>line(`M${24+d} ${178-d*.3}q18 ${30-d} 38 ${6}q20 ${30-d} 42 6q20 ${30-d} 42 6q20 ${30-d} 42 4`,col,8)).join("")+
      line("M28 158q40-60 80-30q40-48 90-6",G,9)+[[62,140],[104,126],[148,132],[86,168],[132,170],[174,164]].map(([x,y])=>line(`M${x-13} ${y}q13 16 26 0`,G,4)).join("")+
      p("M22 172Q-6 150 8 118Q16 142 34 146Z",G);
    const eye=x=>e(x,128,27,29,G)+e(x,131,21,23,W)+c(x+3,134,13,"#1d130f")+c(x+8,128,4.5,"#fff")+line(`M${x-30} 108q26-30 58-4`,W,11)+line(`M${x-28} 98q24-26 52-6`,O,6);
    const head=
      p("M170 112Q132 78 150 50Q166 82 196 84ZM326 112Q366 78 348 50Q332 82 300 84Z",R,`stroke="${G}" stroke-width="7"`)+
      p("M160 160Q150 62 248 58Q346 62 336 160Q342 196 316 214H180Q154 196 160 160Z",R)+
      p("M248 30Q262 52 252 64Q276 50 282 66Q300 66 296 84Q268 74 248 96Q228 74 200 84Q196 66 214 66Q220 50 244 64Q234 52 248 30Z",G)+
      c(248,86,15,"#e8f4ff",)+c(248,86,15,"none")+`<circle cx="248" cy="86" r="15" fill="none" stroke="${O}" stroke-width="5"/>`+
      line("M248 30V10",G,5)+c(248,9,9,R)+
      eye(212)+eye(284)+
      p("M218 170Q248 146 278 170Q286 188 264 190Q248 180 232 190Q210 188 218 170Z",G)+c(233,176,5,"#8a2a0a")+c(263,176,5,"#8a2a0a")+
      p("M180 192Q248 172 316 192Q310 252 248 254Q186 252 180 192Z","#5c0b0b")+
      p("M190 193Q248 180 306 193L298 206L286 196L274 208L262 195L248 208L234 195L222 208L210 196L198 206Z",W)+
      e(248,234,30,13,"#ff6b6b")+
      line("M178 190Q184 258 248 260Q312 258 318 190",G,11)+
      [180,192,207,226,248,270,289,304,316].map((x,i)=>p(`M${x-9} ${[206,226,244,254,260,254,244,226,206][i]}q9 34 18 0Z`,W)).join("")+
      [[178,166],[318,166]].map(([x,y])=>c(x,y,13,O)+c(x,y,6,G)).join("");
    // Ông Địa cầm quạt.
    const diaX=372;
    const dia=leg(`M${diaX-14} 236L${diaX-20} 276`,diaX-22,278)+leg(`M${diaX+14} 236L${diaX+24} 274`,diaX+24,276)+
      p(`M${diaX-36} 244Q${diaX-44} 176 ${diaX} 172Q${diaX+44} 176 ${diaX+36} 244Z`,"#2f9e5b")+line(`M${diaX-34} 222q34 16 68 0`,G,9)+
      c(diaX,146,31,"#f6c7a3")+p(`M${diaX-31} 140q4-34 31-32t31 32q-31-22-62 0Z`,"#2b1a12")+
      line(`M${diaX-18} 142q7-8 14 0M${diaX+4} 142q7-8 14 0`,"#3a1d10",3.5)+c(diaX-19,156,6,"#f08a78")+c(diaX+19,156,6,"#f08a78")+p(`M${diaX-16} 158q16 22 32 0Z`,"#8a1f14")+
      line(`M${diaX+24} 196L${diaX+38} 166`,"#f6c7a3",9)+e(diaX+40,140,22,30,G,'transform="rotate(18 '+(diaX+40)+' 140)"')+line(`M${diaX+38} 168L${diaX+46} 118M${diaX+38} 168L${diaX+28} 122M${diaX+38} 168L${diaX+58} 130`,O,2.5);
    const hang=(x,y)=>line(`M${x} 0V${y}`,"#e9d9a8",2)+lantern(x,y);
    return `<svg viewBox="0 0 430 290" width="410" height="277">`+p("M0 290V274Q110 258 220 276T430 270V290Z","#1f5c4a")+hang(44,28)+hang(100,6)+hang(398,20)+legs+body+head+dia+`</svg>`;
  })();
  art.trungthu[0]=lionDance;
  return art[key];
}

function renderTheme(){
  const body = document.body;
  if(!body || !body.dataset || !body.appendChild) return;
  const choice = state.theme || "auto";
  const key = choice === "auto" ? themeForDate(new Date()) : choice;
  if(key === shownTheme) return;
  shownTheme = key;

  const theme = THEMES[key];
  body.dataset.theme = theme ? key : "";
  const mark = document.querySelector(".brand-mark");
  if(mark) mark.textContent = theme ? theme.icon : "◈";
  const sub = document.querySelector(".brand-sub");
  if(sub) sub.textContent = theme ? `BY PHONGLG · ${theme.text}` : "BY PHONGLG";

  renderTitle(key);
  $("#themeFx")?.remove?.();
  if(!theme) return;
  const fx = document.createElement("div");
  fx.id = "themeFx";
  if(key === "noel"){
    const art = noelArt();
    [["fx-art fx-art--left", art.tree], ["fx-art fx-art--right", art.friends]].forEach(([cls,svg])=>{
      const box = document.createElement("div");
      box.className = cls;
      box.innerHTML = svg;
      fx.appendChild(box);
    });
  }else if(key === "newyear"){
    addTetDecor(fx);
  }else{
    (seasonArt(key) || []).forEach((svg,i)=>{
      const box = document.createElement("div");
      box.className = "fx-art " + (i ? "fx-art--right" : "fx-art--left");
      box.innerHTML = svg;
      fx.appendChild(box);
    });
  }
  theme.corners.forEach((icon,i)=>{
    const c = document.createElement("span");
    c.className = "fx-corner fx-corner--" + i;
    c.textContent = icon;
    fx.appendChild(c);
  });
  startThemeCanvas(fx, key);
  body.appendChild(fx);
}

function ensureThemeUI(){
  const timebar = document.querySelector(".timebar");
  if(!canEdit || !timebar || $("#themeSelect")?.dataset.ready) return;
  const select = document.createElement("select");
  select.id = "themeSelect";
  select.className = "btn btn--ghost";
  select.dataset.ready = "1";
  [["auto","🎨 Chủ đề: tự động"],["off","Giao diện thường"],["noel","🎄 Giáng sinh"],["newyear","🧧 Tết cổ truyền"],["party","🥂 Happy New Year"],["spring","🌸 Mùa xuân"],["summer","☀️ Mùa hạ"],["autumn","🍁 Mùa thu"],["winter","❄️ Mùa đông"],["vn304","⭐ 30/4 – 1/5"],["vn29","⭐ Quốc khánh 2/9"],["halloween","🎃 Halloween"],["trungthu","🏮 Trung Thu"]]
    .forEach(([value,label])=>{
      const o = document.createElement("option");
      o.value = value; o.textContent = label;
      select.appendChild(o);
    });
  select.value = state.theme || "auto";
  select.addEventListener("change", ()=>{
    state.theme = select.value;
    renderTheme();
    saveState();
  });
  timebar.appendChild(select);
}

function renderKpis(projected, now){
  // Đang ở chế độ mô phỏng thì luôn hiện các nút điều khiển.
  document.body?.classList?.toggle("sim-on", !isRealtimeMode());

  const row = $("#kpiRow");
  if(!row || !row.dataset.ready) return;

  const today = projected.filter(e => e && !e.empty && sameCalendarDate(new Date(e.entryTime), now));
  const total = today.length;
  const entered = today.filter(e => e.tick <= state.currentTick).length;
  const exited = getActiveEntryLog().filter(e =>
    e && !e.empty && e.exitTime &&
    new Date(e.exitTime) <= now && sameCalendarDate(new Date(e.exitTime), now)
  ).length;
  const percent = total ? Math.round(entered * 100 / total) : 0;
  const card = (cls, label, value) => `<div class="kpi ${cls}"><span>${label}</span><b>${value}</b></div>`;

  row.innerHTML =
    card("", "Dự kiến vào hôm nay", total) +
    card("kpi--in", `Đã vào (${percent}%)`, entered) +
    card("", "Còn lại", total - entered) +
    card("kpi--out", "Đã ra hôm nay", exited) +
    `<div class="kpi-bar"><i style="width:${percent}%"></i></div>`;
}

function renderTodayInput(projected, now){
  const anchorEl = $("#todayForecast");
  if(!anchorEl || !anchorEl.parentNode) return;

  let box = $("#todayInput");
  if(!box || !box.dataset.ready){
    const head = document.createElement("div");
    head.className = "panel-head panel-head--tight";
    head.innerHTML = "<h2>Dự kiến vào chuyền hôm nay</h2>";
    box = document.createElement("div");
    box.id = "todayInput";
    box.className = "forecast-list";
    box.dataset.ready = "1";
    // Đặt ngay trên mục "Dự kiến ra chuyền hôm nay".
    const before = anchorEl.previousElementSibling || anchorEl;
    anchorEl.parentNode.insertBefore(head, before);
    anchorEl.parentNode.insertBefore(box, before);
  }

  const lots = new Map();
  let total = 0, entered = 0, empty = 0;
  projected.forEach(e=>{
    if(!e || !sameCalendarDate(new Date(e.entryTime), now)) return;
    if(e.empty){ empty++; return; }
    if(!lots.has(e.lotId)) lots.set(e.lotId, {code:e.code, first:e.entryTime, last:e.entryTime, count:0});
    const o = lots.get(e.lotId);
    o.last = e.entryTime;
    o.count++;
    total++;
    if(e.tick <= state.currentTick) entered++;
  });

  const row = (lot, time, qty) =>
    `<div class="forecast-row"><span class="lot">${lot}</span><span class="time">${time}</span><span class="qty">${qty}</span></div>`;

  let html = Array.from(lots.values())
    .map(o => row(
      swatch(o.code) + escapeHtml(o.code),
      `${fmtTime(o.first)}–${fmtTime(o.last)}`,
      `${o.count} xe`
    ))
    .join("");

  if(total) html += row("Tổng", `đã vào ${entered}`, `${total} xe`);
  if(empty) html += `<div class="empty-note">Thiếu lot cho ${empty} xe — cần nhập thêm vào hàng đợi.</div>`;
  box.innerHTML = html || `<div class="empty-note">Hôm nay chưa có xe dự kiến vào chuyền.</div>`;
}

function renderForecasts(){
  const now = new Date(state.simTime);
  const cap = capacity(state.config);

  const projected = projectEndOfDay();
  renderTodayInput(projected, now);
  renderKpis(projected, now);
  renderNotice();
  renderTheme();
  const forecast = summarizeByExitToday(projected, e=> sameCalendarDate(new Date(e.exitTime), now));
  const forecastEl = $("#todayForecast");
  forecastEl.innerHTML = "";
  if(!forecast.length){
    forecastEl.innerHTML = `<div class="empty-note">Chưa có lot nào dự kiến hoàn thành hôm nay.</div>`;
  } else {
    forecast.sort((a,b)=> new Date(a.lastExit)-new Date(b.lastExit));
    forecast.forEach(f=>{
      const row = document.createElement("div");
      row.className = "forecast-row";
      row.innerHTML = `<span class="lot">${swatch(f.code)}${escapeHtml(f.code)}</span><span class="time">~${fmtTime(f.lastExit)}</span><span class="qty">${f.count} xe</span>`;
      forecastEl.appendChild(row);
    });
  }

  const activeLog =
  getActiveEntryLog();

const completed =
  summarizeByExitToday(
    activeLog,
    e =>
      sameCalendarDate(
        new Date(e.exitTime),
        now
      ) &&
      (e.tick + cap) <=
      state.currentTick
  );
  const doneEl = $("#completedTodaySummary");
  doneEl.innerHTML = "";
  if(!completed.length){
    doneEl.innerHTML = `<div class="empty-note">Chưa có xe nào hoàn thành hôm nay.</div>`;
  } else {
    completed.sort((a,b)=> new Date(a.lastExit)-new Date(b.lastExit));
    let total = 0;
    completed.forEach(f=>{
      total += f.count;
      const row = document.createElement("div");
      row.className = "forecast-row";
      row.innerHTML = `<span class="lot">${swatch(f.code)}${escapeHtml(f.code)}</span><span class="time">${fmtTime(f.lastExit)}</span><span class="qty">${f.count} xe</span>`;
      doneEl.appendChild(row);
    });
    const totalRow = document.createElement("div");
    totalRow.className = "forecast-row";
    totalRow.style.borderColor = "var(--good)";
    totalRow.innerHTML = `<span class="lot">Tổng</span><span class="time"></span><span class="qty">${total} xe</span>`;
    doneEl.appendChild(totalRow);
  }
}

let dragState = null;

/*
  Số người dùng nhập là số THỰC TẾ: giữ nguyên tick và giờ,
  xếp lại xe tính từ xe đầu tiên của lot này.
*/
function setLotTotal(lot, newTotal){
  const log = state.entryLog;
  const start = log.findIndex(e => e && !e.empty && e.lotId === lot.id);
  lot.originalQty = newTotal;
  if(start < 0) return;

  const slots = [];
  for(let i=start; i<log.length; i++){
    if(log[i] && !log[i].empty) slots.push(i);
  }
  const ids = Array(newTotal).fill(lot.id)
    .concat(slots.map(i=>log[i].lotId).filter(id=>id!==lot.id))
    .slice(0, slots.length);

  const used = rebuildConsumedMapFromLog(log.slice(0,start));
  ids.forEach(id => used[id] = (used[id]||0) + 1);
  while(ids.length < slots.length){
    const next = nextAvailableLot(state.lots, used);
    if(!next) break;
    ids.push(next.id);
    used[next.id] = (used[next.id]||0) + 1;
  }

  const byId = new Map(state.lots.map(l=>[l.id,l]));
  slots.forEach((i,n)=>{
    const l = byId.get(ids[n]);
    if(l){
      log[i] = Object.assign({}, log[i], {lotId:l.id, code:l.code, model:l.model, spec:l.spec});
    } else if(ids[n] === undefined){
      log[i] = Object.assign({}, log[i], {lotId:null, code:null, model:null, spec:null,
        unitIndex:null, totalQty:null, exitTime:null, empty:true});
    }
  });

  const count = {};
  log.forEach(e=>{
    if(!e || e.empty) return;
    e.unitIndex = count[e.lotId] = (count[e.lotId]||0) + 1;
    const l = byId.get(e.lotId);
    if(l) e.totalQty = l.originalQty;
  });
  state.consumedMap = count;
}

// Tính lại giờ ra của các xe chưa ra chuyền theo ca làm mới nhất.
function refreshFutureExits(){
  const now = Date.now();
  const anchor = getAnchor(state.config);
  const cap = capacity(state.config);
  const today = new Date().setHours(0,0,0,0);
  state.entryLog.forEach(e=>{
    if(!e) return;
    if(new Date(e.entryTime).getTime() >= today){
      const start = computeEntryTimeForTick(e.tick, anchor, state.config);
      if(start) e.entryTime = start.toISOString();
    }
    if(e.empty || !(new Date(e.exitTime).getTime() > now)) return;
    const t = computeEntryTimeForTick(e.tick + cap, anchor, state.config);
    if(t) e.exitTime = t.toISOString();
  });
}

/*
  Đặt sản lượng thực tế cho 1 ngày (qty = null: quay về KHSX).
  Thứ tự xe giữ nguyên, chỉ tính lại giờ từ ngày đó trở đi.
  Thiếu xe thì lấy thêm từ hàng đợi, dư thì trả về hàng đợi.
*/
function setDayActual(ymd, qty){
  if(!canModifyQueue()) return "Cần đăng nhập admin và ở chế độ Thời gian thực.";
  if(!ymd) return "Chưa chọn ngày.";
  if(qty !== null && !(Number.isInteger(qty) && qty >= 0)) return "Số xe không hợp lệ.";

  const date = new Date(`${ymd}T12:00:00`);
  const window_ = getDayProductionWindow(date, state.config);
  if(!window_.planned || !(window_.workSeconds > 0))
    return "Ngày này không có giờ làm trong KHSX (hoặc là ngày nghỉ).";
  if(ymd < state.config.lineStartDate) return "Ngày này trước ngày bắt đầu chuyền.";

  state.dayActuals = state.dayActuals || {};
  if(qty === null) delete state.dayActuals[ymd];
  else state.dayActuals[ymd] = qty;
  dayIndexReset();

  const anchor = getAnchor(state.config);
  const day = dayIndexFindForDate(date, anchor, state.config);
  const cap = capacity(state.config);
  if(day){
    const first = Math.max(0, day.cumBefore - cap);
    for(let i=first; i<state.entryLog.length; i++){
      const e = state.entryLog[i];
      if(!e) continue;
      if(i >= day.cumBefore){
        const t = computeEntryTimeForTick(i+1, anchor, state.config);
        if(t) e.entryTime = t.toISOString();
      }
      if(!e.empty){
        const x = computeEntryTimeForTick(i+1+cap, anchor, state.config);
        if(x) e.exitTime = x.toISOString();
      }
    }
  }

  recompute();
  renderAll();
  saveState();
  return null;
}
window.LP.setDayActual = setDayActual;

function ensureActualUI(){
  const timebar = document.querySelector(".timebar");
  if(!canEdit || !timebar || $("#actualBtn")?.dataset.ready) return;

  const btn = document.createElement("button");
  btn.id = "actualBtn";
  btn.type = "button";
  btn.className = "btn btn--ghost";
  btn.dataset.ready = "1";
  btn.textContent = "✎ Sản lượng thực tế";
  timebar.appendChild(btn);

  const box = document.createElement("dialog");
  box.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:8px;min-width:260px">
      <b>Sản lượng thực tế theo ngày</b>
      <label>Ngày <input type="date" name="day"></label>
      <label>Số xe thực tế <input type="number" name="qty" min="0" step="1"></label>
      <div class="actual-info"></div>
      <button type="button" data-act="apply">Áp dụng</button>
      <button type="button" data-act="reset">Về đúng KHSX</button>
      <button type="button" data-act="close">Đóng</button>
      <div class="actual-list"></div>
    </div>`;
  document.body.appendChild(box);

  const q = sel => box.querySelector(sel);
  const planOf = ymd => getPlanDay(new Date(`${ymd}T12:00:00`));
  const show = message => {
    const ymd = q('[name="day"]').value;
    const plan = planOf(ymd);
    const actual = (state.dayActuals || {})[ymd];
    q('[name="qty"]').value = actual ?? (plan ? plan.plannedQty : "");
    q(".actual-info").textContent =
      message || (plan ? `KHSX: ${plan.plannedQty} xe` : "Chưa có KHSX cho ngày này.");
    q(".actual-list").innerHTML = Object.entries(state.dayActuals || {})
      .sort().reverse().slice(0,10)
      .map(([d,n]) => `<div>${escapeHtml(d)}: ${escapeHtml(n)} xe (KHSX ${escapeHtml(planOf(d)?.plannedQty ?? "—")})</div>`)
      .join("");
  };

  btn.addEventListener("click", ()=>{
    q('[name="day"]').value = fmtYMD(new Date());
    show();
    box.showModal();
  });
  q('[name="day"]').addEventListener("change", ()=>show());
  q('[data-act="close"]').addEventListener("click", ()=>box.close());
  const apply = qty => {
    const ymd = q('[name="day"]').value;
    const label = qty === null ? "về đúng KHSX" : `thành ${qty} xe`;
    if(!confirm(`Đặt sản lượng ngày ${ymd} ${label}? Giờ vào/ra từ ngày này sẽ được tính lại.`)) return;
    const error = setDayActual(ymd, qty);
    show(error || "Đã cập nhật.");
  };
  q('[data-act="apply"]').addEventListener("click", ()=>{
    const value = q('[name="qty"]').value;
    apply(value === "" ? NaN : Number(value));
  });
  q('[data-act="reset"]').addEventListener("click", ()=>apply(null));
}

const GUIDE = [
  ["Xem chuyền (mọi người)", [
    "Sơ đồ chuyền: vị trí xe ở Trim, Chassis, Final. Mỗi màu là một lot.",
    "Cột bên phải: xe đang vào, dự kiến vào và ra hôm nay, xe đã hoàn thành.",
    "Nhật ký sản xuất: giờ vào và giờ dự kiến ra của từng xe."
  ]],
  ["Mô phỏng", [
    "Dùng ▶, tốc độ, tua nhanh hoặc Đặt giờ rồi Áp dụng để xem trước.",
    "Mô phỏng không sửa lịch sử thực tế. Xong thì chuyển về Thời gian thực."
  ]],
  ["Đăng nhập (người quản lý)", [
    "Bấm 🔒 Đăng nhập. Chỉ người đăng nhập mới sửa được dữ liệu.",
    "Chỉ mở một tab đăng nhập để tránh ghi đè lẫn nhau."
  ]],
  ["Nhập dữ liệu", [
    "📅 Nhập KHSX: file Excel có ngày, Working Hours và sản lượng. Nhập tháng sau trước khi hết tháng.",
    "⇪ Nhập lot: chọn file, chọn đúng cột (hoặc hàng), rồi Nhập vào hàng đợi.",
    "Đổi thứ tự từ một lot: ở ô Vị trí chèn chọn Thay thế từ lot…, file chỉ gồm thứ tự mới từ vị trí đó.",
    "⚙ Cấu hình: sức chứa, ca làm, giờ nghỉ, ngày nghỉ. Lưu xong nhấn F5."
  ]],
  ["Hàng đợi lot", [
    "Kéo thả ☰ để đổi thứ tự các lot chưa vào hết.",
    "Sửa Tổng SL rồi nhấn Enter để cắt hoặc bù xe. Lot đã vào chuyền sẽ được xếp lại lịch sử.",
    "+ Thêm lot: chèn đầu hàng đợi sẽ chen ngang lot đang chạy.",
    "Lot đã vào hết được ẩn, bấm Lot đã vào hết để xem và sửa."
  ]],
  ["Sản lượng thực tế", [
    "Bấm ✎ Sản lượng thực tế, chọn ngày, nhập số xe, Áp dụng.",
    "Nên nhập khi đã chốt sản lượng. Về đúng KHSX để huỷ điều chỉnh."
  ]],
  ["Giờ làm việc", [
    "Không ngày nào chạy quá 19:00. Ngày 10,5h chạy từ 07:00 đến 19:00.",
    "Ngày không có KHSX hoặc ngày nghỉ thì không có xe vào chuyền."
  ]]
];

function ensureGuideUI(){
  const timebar = document.querySelector(".timebar");
  if(!timebar || $("#guideBtn")?.dataset.ready) return;

  const btn = document.createElement("button");
  btn.id = "guideBtn";
  btn.type = "button";
  btn.className = "btn btn--ghost";
  btn.dataset.ready = "1";
  btn.textContent = "❓ Hướng dẫn";
  timebar.appendChild(btn);

  const box = document.createElement("dialog");
  box.style.cssText = "max-width:640px;width:90vw;max-height:85vh;overflow:auto;background:#1b1f27;color:#e6e8ee;border:1px solid #3a4150;border-radius:10px;padding:20px;line-height:1.6";
  box.innerHTML =
    "<h3>Hướng dẫn sử dụng</h3>" +
    GUIDE.map(([title,items]) =>
      `<h4 style="margin:14px 0 4px">${title}</h4><ul style="padding-left:20px;margin:0">${items.map(i=>`<li>${i}</li>`).join("")}</ul>`
    ).join("") +
    `<p><button type="button" class="btn btn--accent">Đóng</button></p>`;
  document.body.appendChild(box);

  btn.addEventListener("click", ()=>box.showModal());
  box.querySelector("button").addEventListener("click", ()=>box.close());
}

let showDoneLots = false;

function ensureDoneButton(doneCount){
  const actions = document.querySelector(".queue-actions");
  if(!actions) return;
  let btn = $("#btnShowDone");
  if(!btn || !btn.dataset.ready){
    btn = document.createElement("button");
    btn.id = "btnShowDone";
    btn.type = "button";
    btn.className = "btn btn--ghost btn--sm";
    btn.dataset.ready = "1";
    btn.addEventListener("click", ()=>{ showDoneLots = !showDoneLots; renderQueueTable(); });
    actions.insertBefore(btn, actions.firstChild);
  }
  btn.textContent = showDoneLots ? "← Về hàng đợi" : `Lot đã vào hết (${doneCount})`;
}

function renderQueueTable(){

  const tbody = $("#queueTbody");

  tbody.innerHTML = "";

  const consumedMap =
    getActiveConsumedMap();

  const isDone = l => l.originalQty - (consumedMap[l.id] || 0) <= 0;
  const done = state.lots.filter(l => isDone(l) && consumedMap[l.id] > 0);
  ensureDoneButton(done.length);

  // Mặc định: dòng đầu là lot đang vào chuyền.
  // Xem lại: lot vừa xong nằm trên cùng.
  let remaining;
  if(showDoneLots){
    const lastTick = {};
    getActiveEntryLog().forEach(e=>{
      if(e && !e.empty) lastTick[e.lotId] = e.tick;
    });
    remaining = done.sort((x,y)=>(lastTick[y.id]||0) - (lastTick[x.id]||0));
  }else{
    remaining = state.lots.filter(l => !isDone(l));
  }
  const qtyHead = tbody.closest && tbody.closest("table")?.querySelectorAll("th")[5];
  if(qtyHead) qtyHead.textContent = "Tổng SL";
  if(!remaining.length){
    tbody.innerHTML = `<tr><td colspan="8" style="font-family:var(--font-sans); color:var(--text-dim); text-align:center; padding:22px;">${showDoneLots ? "Chưa có lot nào vào hết chuyền." : "Hàng đợi trống — nhập lot từ Excel/CSV hoặc thêm thủ công."}</td></tr>`;
    return;
  }
  remaining.forEach((lot, idx)=>{
    const consumed = consumedMap[lot.id]||0;
    const remQty = lot.originalQty - consumed;
    const tr = document.createElement("tr");
    tr.draggable = canModifyQueue() && remQty > 0;
    tr.dataset.id = lot.id;
    tr.innerHTML = `
      <td class="col-drag"><span class="drag-handle">☰</span></td>
      <td>${idx+1}</td>
      <td>${swatch(lot.code)}${escapeHtml(lot.code)}</td>
      <td>${escapeHtml(lot.model)}</td>
      <td>${escapeHtml(lot.spec)}</td>
      <td><input type="number" class="qty-input" min="0" value="${lot.originalQty}" data-id="${lot.id}" ${canModifyQueue()?"":"disabled"}> <small>còn ${Math.max(0,remQty)}</small></td>
      <td>${consumed}</td>
      <td><button class="row-btn" data-del="${lot.id}" title="Xoá phần còn lại" ${canModifyQueue() && remQty > 0 ?"":"disabled"}>✕</button></td>
    `;
    tbody.appendChild(tr);
  });

  tbody.querySelectorAll(".qty-input").forEach(inp=>{
    inp.addEventListener("change", ()=>{
      const id = Number(inp.dataset.id);
      const lot = state.lots.find(l=>l.id===id);
      if(!lot) return;
      const value = parseInt(inp.value,10);
      const consumed = state.consumedMap[id]||0;
      inp.blur();
      if(!canModifyQueue() || !(value >= 0)){ renderAll(); return; }
      if(consumed > 0 && !confirm(`Lot ${lot.code}: đặt tổng số xe thực tế là ${value}? Các xe phía sau trong lịch sử sẽ được xếp lại.`)){
        renderAll(); return;
      }
      setLotTotal(lot, value);
      recompute();
      renderAll(); saveState();
      toast(`Đã cập nhật lot ${lot.code}: ${value} xe.`);
    });
  });
  tbody.querySelectorAll("[data-del]").forEach(btn=>{
    btn.addEventListener("click", ()=>{
      const id = Number(btn.dataset.del);
      const lot = state.lots.find(l=>l.id===id);
      if(!lot) return;
      const consumed = consumedMap[id]||0;
      if(consumed===0){
        state.lots = state.lots.filter(l=>l.id!==id);
      } else {
        setLotTotal(lot, consumed);
      }
      toast(`Đã xoá phần còn lại của lot ${escapeHtml(lot.code)}`);
      renderAll(); saveState();
    });
  });

  tbody.querySelectorAll("tr[draggable]").forEach(row=>{
    row.addEventListener("dragstart", e=>{
      dragState = Number(row.dataset.id);
      row.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
    });
    // Khi đang kéo chỉ di chuyển dòng trên màn hình; thả ra mới ghi và lưu.
    row.addEventListener("dragover", e=>{
      e.preventDefault();
      if(dragState===null) return;
      const dragged = tbody.querySelector(`tr[data-id="${dragState}"]`);
      if(!dragged || dragged===row) return;
      const rect = row.getBoundingClientRect();
      const before = (e.clientY - rect.top) < rect.height/2;
      tbody.insertBefore(dragged, before ? row : row.nextSibling);
    });
    row.addEventListener("dragend", ()=>{
      row.classList.remove("dragging");
      dragState = null;
      reorderLots(Array.from(tbody.querySelectorAll("tr[draggable]")).map(r=>Number(r.dataset.id)));
      renderAll();
      saveState();
    });
  });
}

function reorderLots(visibleIds){
  const byId = new Map(state.lots.map(l=>[l.id,l]));
  const visible = new Set(visibleIds);
  let i = 0;
  state.lots = state.lots.map(l => visible.has(l.id) ? byId.get(visibleIds[i++]) : l);
}

function renderLogTable(){
  const tbody = $("#logTbody");
  tbody.innerHTML = "";
  const cap = capacity(state.config);
  const recent =
  getActiveEntryLog()
    .slice(-60)
    .reverse();
  if(!recent.length){
    tbody.innerHTML = `<tr><td colspan="8" style="font-family:var(--font-sans); color:var(--text-dim); text-align:center; padding:18px;">Chưa có dữ liệu.</td></tr>`;
    return;
  }
  recent.forEach(e=>{
    const tr = document.createElement("tr");
    let statusHtml;
    if(e.empty){
      statusHtml = `<span class="status-tag status-tag--wait">Trống</span>`;
    } else if((e.tick+cap)<=state.currentTick){
      statusHtml = `<span class="status-tag status-tag--done">Hoàn thành</span>`;
    } else {
      statusHtml = `<span class="status-tag status-tag--live">Đang chạy</span>`;
    }
    tr.innerHTML = `
      <td>${e.tick}</td>
      <td>${fmtDateTime(e.entryTime)}</td>
      <td>${fmtDateTime(e.exitTime)}</td>
      <td>${e.empty?"—":(swatch(e.code)+escapeHtml(e.code))}</td>
      <td>${e.empty?"—":escapeHtml(e.model)}</td>
      <td>${e.empty?"—":escapeHtml(e.spec)}</td>
      <td>${e.empty?"—":`${e.unitIndex}/${e.totalQty}`}</td>
      <td>${statusHtml}</td>
    `;
    tbody.appendChild(tr);
  });
}

function renderAll(){
  renderClock();
  renderLineDiagram();
  renderNowEntering();
  renderForecasts();
  // Không vẽ lại khi đang kéo thả hoặc đang gõ số lượng.
  const typing = document.activeElement && document.activeElement.classList &&
    document.activeElement.classList.contains("qty-input");
  if(dragState === null && !typing) renderQueueTable();
  renderLogTable();
}

/* ---------------------------------------------------------
   7. TIME ENGINE
   --------------------------------------------------------- */

/*
  LINE PULSE TIME ENGINE

  Có 2 chế độ:

  1. REALTIME
     - Mặc định.
     - Đồng hồ = thời gian thực của thiết bị.
     - Đóng web bao lâu không quan trọng.
     - Mở lại lúc nào => lấy đúng thời gian lúc đó.
     - Không phụ thuộc requestAnimationFrame khi web bị đóng.

  2. SIMULATION
     - Dùng state.simTime.
     - Có Play / Pause.
     - Có tốc độ x1 / x10 / x60 / x300 / x1800.
     - Có tua ±1p / ±15p / ±1h.
     - Có thể nhập thời gian thủ công.
*/


function isRealtimeMode(){
  return state.timeMode === "realtime";
}


/* =========================================================
   SET THỜI GIAN
   ========================================================= */

function setSimTime(date, options = {}){

  if(!(date instanceof Date) || isNaN(date.getTime())){
    console.warn("setSimTime: thời gian không hợp lệ", date);
    return;
  }

  state.simTime = date.toISOString();
  state.lastTimeSync = new Date().toISOString();

  recompute();
  renderAll();

  if(options.save !== false){
    throttledTimeSave();
  }
}


/* =========================================================
   CHUYỂN REAL TIME
   ========================================================= */

function switchToRealtime(){

  state.timeMode = "realtime";

  // Ngay khi chuyển sang REAL TIME,
  // lấy đồng hồ thật ngay lập tức.
  const now = new Date();

  state.simTime = now.toISOString();
  state.lastTimeSync = now.toISOString();

  // REAL TIME luôn chạy.
  rememberViewMode();
  playing = true;
  lastFrameTs = null;

  recompute();
  renderAll();

  updateTimeModeUI();

  saveState();

  toast("Đã chuyển sang thời gian thực.");
}


/* =========================================================
   CHUYỂN SIMULATION
   ========================================================= */

function switchToSimulation(){

  /*
    Khi chuyển từ REAL TIME sang SIMULATION:

    - Không thay đổi entryLog
    - Không reset currentTick
    - Không thay đổi lịch sử sản xuất
    - Chỉ chuyển chế độ thời gian

    simTime hiện tại được giữ nguyên làm điểm bắt đầu.
  */

  state.timeMode = "simulation";
  rememberViewMode();

  playing = true;
  lastFrameTs = null;

  recompute();
  renderAll();

  updateTimeModeUI();

  saveState();

  toast("Đã chuyển sang thời gian mô phỏng.");
}


/* =========================================================
   TUA THỜI GIAN
   ========================================================= */

async function jump(seconds){

  /*
    Tua thời gian chỉ có ý nghĩa trong SIMULATION.

    Nếu đang REAL TIME thì không cho tua,
    vì REAL TIME phải luôn bám đồng hồ thật.
  */

  if(isRealtimeMode()){
    toast("REAL TIME đang chạy theo đồng hồ thực.");
    return;
  }

  const current = new Date(state.simTime);

  const next = new Date(
    current.getTime() + Number(seconds) * 1000
  );
  await ensurePlanForDate(next);
  setSimTime(next);

  // Lưu ngay sau thao tác tua.
  saveState();
}


/* =========================================================
   RESET SIMULATION
   ========================================================= */

function resetSimulationTime(){

  /*
    RESET chỉ reset thời gian mô phỏng.

    KHÔNG xóa lịch sử thực tế.
  */

  simulationViewLog = [];
  simulationViewConsumedMap = {};

  if(isRealtimeMode()){

    // REAL TIME: lấy thời gian thực hiện tại.
    state.simTime =
      new Date().toISOString();

  }else{

    // SIMULATION: đưa về đầu ca.
    state.simTime =
      getAnchor(
        state.config
      ).toISOString();

  }

  state.currentTick = 0;

  recompute();
  renderAll();

  saveState();
}


/* =========================================================
   CLOCK ENGINE
   ========================================================= */

let lastSimRender = 0;
let lastRenderKey = "";
let lastFullRender = 0;

// Chỉ tính và vẽ lại cả trang khi có xe mới, sang ngày, đổi chế độ
// (hoặc 30 giây một lần). Còn lại chỉ cập nhật đồng hồ.
function refreshIfChanged(){
  const now = Date.now();
  const key = [state.timeMode, fmtYMD(new Date(state.simTime)),
    computeCurrentTick(state.config, state.simTime)].join("|");
  if(key === lastRenderKey && now - lastFullRender < 30000){
    renderClock();
    return;
  }
  lastRenderKey = key;
  lastFullRender = now;
  recompute();
  renderAll();
}

function tickLoop(ts){

  if(lastFrameTs === null){
    lastFrameTs = ts;
  }

  const deltaReal =
    Math.max(0, (ts - lastFrameTs) / 1000);

  lastFrameTs = ts;


  /* -------------------------------------------------------
     REAL TIME
     ------------------------------------------------------- */

  if(isRealtimeMode()){

    /*
      Không cộng deltaReal.

      Không dùng:
        simTime += deltaReal

      Vì khi tab bị đóng / máy tắt,
      requestAnimationFrame không chạy.

      Thay vào đó:
        simTime = Date.now()

      Vì vậy mở lại web sau 2 tiếng
      => thời gian tự nhảy đúng 2 tiếng.
    */

    const now = new Date();

    state.simTime = now.toISOString();
    state.lastTimeSync = state.simTime;

    /*
      Không cần recompute 60 lần/giây.
      1 lần/giây là đủ cho đồng hồ và logic line.
    */

    if(
      now.getTime() - lastRealtimeRender >= 1000
    ){

      lastRealtimeRender = now.getTime();
      refreshIfChanged();

      throttledTimeSave();
    }

  }


  /* -------------------------------------------------------
     SIMULATION
     ------------------------------------------------------- */

  else if(playing){

    const current =
      new Date(state.simTime);

    const next =
      new Date(
        current.getTime()
        + deltaReal * speed * 1000
      );

    state.simTime = next.toISOString();
    state.lastTimeSync = new Date().toISOString();

    // Vẽ lại tối đa 5 lần/giây; vẽ mỗi khung hình (60 lần/giây) sẽ giật.
    if(ts - lastSimRender >= 200){
      lastSimRender = ts;
      refreshIfChanged();
    }else{
      renderClock();
    }

    /*
      Không save mỗi frame.
      Chỉ lưu định kỳ.
    */
    throttledTimeSave();
  }


  requestAnimationFrame(tickLoop);
}


/* =========================================================
   SAVE TIME THROTTLE
   ========================================================= */

function throttledTimeSave(){

  if(realtimeSaveTimer){
    return;
  }

  /*
    REAL TIME:
      Không cần ghi database mỗi giây.

    SIMULATION:
      Cũng không cần ghi mỗi frame.

    10 giây là đủ để tránh spam Supabase.
  */

  realtimeSaveTimer = setTimeout(async ()=>{

    realtimeSaveTimer = null;

    try{
      await saveState();
    }catch(e){
      console.warn(
        "Không thể lưu time state:",
        e
      );
    }

  }, 10000);
}


/* =========================================================
   TIME MODE UI
   ========================================================= */

function ensureTimeModeUI(){

  // Nếu đã tồn tại thì không tạo lại.
  if($("#timeModeSelect")){
    return;
  }

  const timebar =
    document.querySelector(".timebar");

  if(!timebar){
    console.warn(
      "Không tìm thấy .timebar"
    );
    return;
  }

  const group =
    document.createElement("div");

  group.className = "timebar-group";

  group.innerHTML = `
    <label class="timebar-label">
      Chế độ
    </label>

    <select id="timeModeSelect">
      <option value="realtime">
        🟢 Thời gian thực
      </option>

      <option value="simulation">
        🔵 Mô phỏng
      </option>
    </select>
  `;

  /*
    Chèn vào đầu timebar.
  */

  timebar.insertBefore(
    group,
    timebar.firstChild
  );


  $("#timeModeSelect").value =
    state.timeMode;


  $("#timeModeSelect").addEventListener(
    "change",
    e=>{

      const mode = e.target.value;

      if(mode === "realtime"){
        switchToRealtime();
      }else{
        switchToSimulation();
      }

    }
  );
}


/* =========================================================
   CẬP NHẬT UI
   ========================================================= */

function updateTimeModeUI(){

  const select =
    $("#timeModeSelect");

  if(select){
    select.value =
      state.timeMode;
  }


  const playBtn =
    $("#playPauseBtn");

  const speedSelect =
    $("#speedSelect");

  const setTimeInput =
    $("#setTimeInput");

  const applyTimeBtn =
    $("#applyTimeBtn");

  const jumpButtons =
    $$("[data-jump]");


  if(isRealtimeMode()){

    /*
      REAL TIME:
      - Không cần Play/Pause.
      - Không cần speed.
      - Không cho chỉnh thời gian thủ công.
      - Không cho tua.
    */

    if(playBtn){

      playBtn.textContent = "●";

      playBtn.title =
        "Đang chạy theo thời gian thực";

      playBtn.disabled = true;
    }

    if(speedSelect){
      speedSelect.disabled = true;
    }

    if(setTimeInput){
      setTimeInput.disabled = true;
    }

    if(applyTimeBtn){
      applyTimeBtn.disabled = true;
    }

    jumpButtons.forEach(btn=>{
      btn.disabled = true;
    });

  }

  else{

    /*
      SIMULATION:
      Khôi phục toàn bộ điều khiển.
    */

    if(playBtn){

      playBtn.disabled = false;

      playBtn.textContent =
        playing ? "⏸" : "▶";

      playBtn.title =
        "Chạy / Dừng mô phỏng";
    }

    if(speedSelect){
      speedSelect.disabled = false;
    }

    if(setTimeInput){
      setTimeInput.disabled = false;
    }

    if(applyTimeBtn){
      applyTimeBtn.disabled = false;
    }

    jumpButtons.forEach(btn=>{
      btn.disabled = false;
    });
  }
}


/* =========================================================
   THROTTLED SAVE CŨ
   ========================================================= */

let saveThrottle = null;

function throttledSave(){

  if(saveThrottle){
    return;
  }

  saveThrottle = setTimeout(
    ()=>{
      saveState();
      saveThrottle = null;
    },
    1500
  );
}

/* ---------------------------------------------------------
   8. SETTINGS MODAL
   --------------------------------------------------------- */
let holidayDraft = [];

function openSettings(){
  const c = state.config;
  $("#capTrim").value = c.capTrim;
  $("#capChassis").value = c.capChassis;
  $("#capFinal").value = c.capFinal;
  $("#uphInput").value = c.uph;
  $("#taktInput").value = c.takt;
  $("#lineStartDate").value = c.lineStartDate;
  $("#shiftStart").value = c.shiftStart;
  $("#shiftEnd").value = c.shiftEnd;
  renderBreaksList(c.breaks);
  holidayDraft = (c.holidays||[]).slice();
  renderHolidaysList();
  openModal("settingsModal");
}
function renderHolidaysList(){
  const wrap = $("#holidaysList");
  holidayDraft.sort();
  if(!holidayDraft.length){
    wrap.innerHTML = `<div class="empty-note">Chưa có ngày nghỉ nào — mặc định mọi ngày đều sản xuất theo giờ ca ở trên.</div>`;
    return;
  }
  wrap.innerHTML = holidayDraft.map(d=>{
    const [y,m,day] = d.split("-");
    return `<span class="holiday-chip">${day}/${m}/${y}<button class="row-btn" data-hol-del="${d}">✕</button></span>`;
  }).join("");
  wrap.querySelectorAll("[data-hol-del]").forEach(btn=>{
    btn.addEventListener("click", ()=>{
      holidayDraft = holidayDraft.filter(d=>d!==btn.dataset.holDel);
      renderHolidaysList();
    });
  });
}
function renderBreaksList(breaks){
  const wrap = $("#breaksList");
  wrap.innerHTML = "";
  breaks.forEach((b,i)=>{
    const row = document.createElement("div");
    row.className = "break-row";
    row.innerHTML = `
      <input type="time" class="brk-start" value="${b.start}">
      <span style="color:var(--text-dim)">→</span>
      <input type="time" class="brk-end" value="${b.end}">
      <button class="row-btn" data-brk-del="${i}">✕</button>
    `;
    wrap.appendChild(row);
  });
  wrap.querySelectorAll("[data-brk-del]").forEach(btn=>{
    btn.addEventListener("click", ()=>{
      breaks.splice(Number(btn.dataset.brkDel),1);
      renderBreaksList(breaks);
    });
  });
}
function collectBreaksFromForm(){
  return $$("#breaksList .break-row").map(row=>({
    start: row.querySelector(".brk-start").value,
    end: row.querySelector(".brk-end").value
  }));
}

/* ---------------------------------------------------------
   9. IMPORT (EXCEL / CSV)
   --------------------------------------------------------- */
let importCtx = { workbook:null, rawRows:[] };

function parseSheet(sheetName){
  const ws = importCtx.workbook.Sheets[sheetName];
  const rows = XLSX.utils.sheet_to_json(ws, {header:1, raw:false, defval:""});
  importCtx.rawRows = rows;
}

function colLabel(n){ // 0-indexed -> A, B, ... 
  let s=""; n++;
  while(n>0){ const r=(n-1)%26; s=String.fromCharCode(65+r)+s; n=Math.floor((n-1)/26); }
  return s;
}

function renderPreviewTable(){
  const table = $("#previewTable");
  const rows = importCtx.rawRows.slice(0, 16);
  const maxCols = rows.reduce((m,r)=>Math.max(m,r.length),0);
  let html = "<thead><tr><th></th>";
  for(let c=0;c<maxCols;c++) html += `<th>${colLabel(c)}</th>`;
  html += "</tr></thead><tbody>";
  rows.forEach((r,ri)=>{
    html += `<tr><th>${ri+1}</th>`;
    for(let c=0;c<maxCols;c++){ html += `<td>${escapeHtml(r[c])}</td>`; }
    html += "</tr>";
  });
  html += "</tbody>";
  table.innerHTML = html;
}

function buildMappingGrid(){
  const orientation = $("#orientationSelect").value;
  const grid = $("#mappingGrid");
  const rows = importCtx.rawRows;
  const maxCols = rows.reduce((m,r)=>Math.max(m,r.length),0);

  function sampleForRow(ri){ return (rows[ri]||[]).slice(0,4).join(" | ").slice(0,28) || "(trống)"; }
  function sampleForCol(ci){ return rows.slice(0,4).map(r=>r[ci]??"").join(" | ").slice(0,28) || "(trống)"; }

  if(orientation==="rows"){
    const rowOptions = rows.map((r,i)=>`<option value="${i}">Dòng ${i+1}: ${escapeHtml(sampleForRow(i))}</option>`).join("");
    const colOptions = Array.from({length:maxCols}).map((_,c)=>`<option value="${c}">Cột ${colLabel(c)}: ${escapeHtml(sampleForCol(c))}</option>`).join("");
    grid.innerHTML = `
      <div class="form-field"><label>Dòng bắt đầu dữ liệu</label><select id="mapStartRow">${rowOptions}</select></div>
      <div class="form-field"><label>Cột Mã lot</label><select id="mapColCode">${colOptions}</select></div>
      <div class="form-field"><label>Cột Model</label><select id="mapColModel">${colOptions}</select></div>
      <div class="form-field"><label>Cột Spec</label><select id="mapColSpec">${colOptions}</select></div>
      <div class="form-field"><label>Cột Số lượng</label><select id="mapColQty">${colOptions}</select></div>
    `;
  } else {
    const colOptions = Array.from({length:maxCols}).map((_,c)=>`<option value="${c}">Cột ${colLabel(c)}: ${escapeHtml(sampleForCol(c))}</option>`).join("");
    const rowOptions = rows.map((r,i)=>`<option value="${i}">Dòng ${i+1}: ${escapeHtml(sampleForRow(i))}</option>`).join("");
    grid.innerHTML = `
      <div class="form-field"><label>Cột bắt đầu dữ liệu</label><select id="mapStartCol">${colOptions}</select></div>
      <div class="form-field"><label>Dòng Mã lot</label><select id="mapRowCode">${rowOptions}</select></div>
      <div class="form-field"><label>Dòng Model</label><select id="mapRowModel">${rowOptions}</select></div>
      <div class="form-field"><label>Dòng Spec</label><select id="mapRowSpec">${rowOptions}</select></div>
      <div class="form-field"><label>Dòng Số lượng</label><select id="mapRowQty">${rowOptions}</select></div>
    `;
  }
}

function handleFile(file){
  const reader = new FileReader();
  reader.onload = evt=>{
    try{
      const data = new Uint8Array(evt.target.result);
      const wb = XLSX.read(data, {type:"array"});
      importCtx.workbook = wb;
      const sheetSelect = $("#sheetSelect");
      sheetSelect.innerHTML = wb.SheetNames.map(n=>`<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join("");
      parseSheet(wb.SheetNames[0]);
      renderPreviewTable();
      buildMappingGrid();
      $("#importStep2").style.display = "block";
      $("#importConfirmBtn").style.display = "inline-block";
    }catch(err){
      console.error(err);
      toast("Không đọc được file. Kiểm tra định dạng .xlsx/.csv.");
    }
  };
  reader.readAsArrayBuffer(file);
}

// Thêm các lựa chọn "Thay thế từ lot …" (chỉ lot chưa có xe nào vào chuyền).
function fillReplaceOptions(){
  const select = $("#insertPosSelect");
  if(!select) return;
  Array.from(select.querySelectorAll("option[data-replace]")).forEach(o=>o.remove());
  select.value = "end";
  if(!canModifyQueue()) return;
  state.lots.forEach(lot=>{
    if(state.consumedMap[lot.id] > 0) return;
    const option = document.createElement("option");
    option.value = "replace:" + lot.id;
    option.dataset.replace = "1";
    option.textContent = `Thay thế từ lot ${lot.code} — ${lot.model} trở đi`;
    select.appendChild(option);
  });
}

// Trùng lot = cùng mã (bỏ số 0 đầu) và cùng model.
function lotKey(l){
  const clean = v => String(v||"").replace(/\s+/g,"").toUpperCase();
  return clean(l.code).replace(/^0+(?=.)/,"") + "|" + clean(l.model);
}
// Bỏ các lot trong file đã có ở phần được giữ lại.
function splitExisting(newLots, keep){
  const have = new Set(keep.map(lotKey));
  return {
    fresh: newLots.filter(l=>!have.has(lotKey(l))),
    skipped: newLots.filter(l=>have.has(lotKey(l)))
  };
}
function skippedText(skipped){
  if(!skipped.length) return "";
  const names = skipped.slice(0,10).map(l=>`${l.code} ${l.model}`).join(", ");
  return `\n\nBỏ qua ${skipped.length} lot đã có: ${names}${skipped.length>10 ? "…" : ""}`;
}

// Giữ các lot trước vị trí chọn và lot đã vào chuyền, thay phần còn lại.
function replaceFromLot(lotId, newLots){
  if(!canModifyQueue()){ toast("Chuyển về thời gian thực để thay thế hàng đợi."); return false; }
  const start = state.lots.findIndex(l=>l.id===lotId);
  if(start < 0 || state.consumedMap[lotId] > 0){
    toast("Lot này đã vào chuyền hoặc không còn. Hãy chọn lại vị trí.");
    fillReplaceOptions();
    return false;
  }
  const keep = state.lots.filter((l,i)=> i < start || state.consumedMap[l.id] > 0);
  const { fresh, skipped } = splitExisting(newLots, keep);
  if(!fresh.length){
    toast("Các lot trong file đều đã có ở phần giữ lại, không thay đổi gì.");
    return false;
  }
  const message =
    `Xoá ${state.lots.length - keep.length} lot từ ${state.lots[start].code} trở đi và thay bằng ${fresh.length} lot mới?` +
    skippedText(skipped);
  if(!confirm(message)) return false;
  state.lots = keep.concat(fresh);
  return fresh.length;
}

function confirmImport(){
  const orientation = $("#orientationSelect").value;
  const rows = importCtx.rawRows;
  const newLots = [];

  if(orientation==="rows"){
    const startRow = Number($("#mapStartRow").value);
    const cCode = Number($("#mapColCode").value);
    const cModel = Number($("#mapColModel").value);
    const cSpec = Number($("#mapColSpec").value);
    const cQty = Number($("#mapColQty").value);
    for(let r=startRow; r<rows.length; r++){
      const row = rows[r]||[];
      const code = (row[cCode]??"").toString().trim();
      const qty = parseInt(row[cQty],10)||0;
      if(!code || qty<=0) continue;
      newLots.push({id:state.nextId++, code, model:(row[cModel]??"").toString().trim(), spec:(row[cSpec]??"").toString().trim(), originalQty:qty});
    }
  } else {
    const startCol = Number($("#mapStartCol").value);
    const rCode = Number($("#mapRowCode").value);
    const rModel = Number($("#mapRowModel").value);
    const rSpec = Number($("#mapRowSpec").value);
    const rQty = Number($("#mapRowQty").value);
    const maxCols = rows.reduce((m,r)=>Math.max(m,r.length),0);
    for(let c=startCol; c<maxCols; c++){
      const code = ((rows[rCode]||[])[c]??"").toString().trim();
      const qty = parseInt((rows[rQty]||[])[c],10)||0;
      if(!code || qty<=0) continue;
      newLots.push({id:state.nextId++, code, model:((rows[rModel]||[])[c]??"").toString().trim(), spec:((rows[rSpec]||[])[c]??"").toString().trim(), originalQty:qty});
    }
  }

  if(!newLots.length){
    toast("Không tìm thấy lot hợp lệ theo mapping đã chọn.");
    return;
  }

  const pos = $("#insertPosSelect").value;
  let added;
  if(pos.startsWith("replace:")){
    added = replaceFromLot(Number(pos.slice(8)), newLots);
    if(!added) return;
  }else{
    const { fresh, skipped } = splitExisting(newLots, state.lots);
    if(!fresh.length){ toast("Các lot trong file đều đã có trong danh sách."); return; }
    if(skipped.length && !confirm(`Nhập ${fresh.length} lot mới?` + skippedText(skipped))) return;
    if(pos==="start") state.lots.unshift(...fresh);
    else state.lots.push(...fresh);
    added = fresh.length;
  }
  toast(`Đã nhập ${added} lot vào hàng đợi.`);
  closeModal("importModal");
  resetImportUI();
  renderAll(); saveState();
}

function resetImportUI(){
  $("#importStep2").style.display = "none";
  $("#importConfirmBtn").style.display = "none";
  $("#fileInput").value = "";
  importCtx = {workbook:null, rawRows:[]};
}

function downloadTemplate(){
  const sample = [
    ["STT","Mã lot","Model","Spec","Số lượng"],
    [1,"1103","NX4-S1 PE","1.6 Turbo",30],
    [2,"219","KU-S2","1.5 T Special",30],
    [3,"1104","NX4-S1 PE","1.6 Turbo",30],
    [4,"283","Ai3-S6 FL","1.2 AT",30]
  ];
  const ws = XLSX.utils.aoa_to_sheet(sample);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Lots");
  XLSX.writeFile(wb, "mau_thu_tu_lot.xlsx");
}

/* ---------------------------------------------------------
   10. INIT & EVENT WIRING
   --------------------------------------------------------- */
async function init(){

  await initAuth();
  ensureLoginUI();
  ensureActualUI();
  ensureGuideUI();
  ensureDashboardUI();
  ensureNoticeUI();
  ensureThemeUI();
  await loadState();
  refreshFutureExits();

  if(!canEdit){
    let mode = null;
    try{ mode = localStorage.getItem(VIEW_MODE_KEY); }catch(e){}
    state.timeMode = mode === "simulation" ? "simulation" : "realtime";
    ["btnSettings","btnImport","btnImportPlan","btnAddLot","btnClearQueue"].forEach(id=>{
      const btn = $("#"+id);
      if(btn) btn.disabled = true;
    });
  }
  if(loadFailed) toast("Không tải được dữ liệu máy chủ — tạm khoá lưu. Hãy tải lại trang.");

  // Tải KHSX tháng hiện tại và tháng kế tiếp
  await loadPlansAround(new Date());

  /*
    ================================================
    TIME MODE
    ================================================
  */

  // Nếu state cũ chưa có timeMode
  if(
    state.timeMode !== "realtime" &&
    state.timeMode !== "simulation"
  ){
    state.timeMode = "realtime";
  }

  /*
    REAL TIME:
    Khi mở web luôn lấy thời gian thực hiện tại.
    Không sử dụng simTime cũ để làm đồng hồ.
  */

  if(state.timeMode === "realtime"){

    state.simTime = new Date().toISOString();
    state.lastTimeSync = state.simTime;

    playing = true;

  }else{

    // Simulation giữ simTime đã lưu
    playing = false;
  }

  recompute();
  renderAll();

  setupRealtime();

  /*
    Tạo bộ chọn:
    REAL TIME / SIMULATION
  */

  ensureTimeModeUI();
  updateTimeModeUI();

  /*
    clock loop
  */

  requestAnimationFrame(tickLoop);


  /*
    ================================================
    PLAY / PAUSE
    ================================================
  */

  $("#playPauseBtn").addEventListener("click", ()=>{

    // REAL TIME luôn chạy, không pause
    if(state.timeMode === "realtime"){
      return;
    }

    playing = !playing;

    lastFrameTs = null;

    updateTimeModeUI();
    renderClock();
  });


  /*
    ================================================
    SPEED
    ================================================
  */

  $("#speedSelect").addEventListener("change", e=>{
    speed = Number(e.target.value);
  });


  /*
    ================================================
    JUMPS
    ================================================
  */

  $$("[data-jump]").forEach(btn=>{
    btn.addEventListener("click", ()=>{
      jump(Number(btn.dataset.jump));
    });
  });


  /*
    ================================================
    SET TIME
    ================================================
  */

  const t = new Date(state.simTime);
  $("#setTimeInput").value =
    new Date(t.getTime() - t.getTimezoneOffset()*60000)
      .toISOString()
      .slice(0,19);

  $("#applyTimeBtn").addEventListener("click", async ()=>{

    // Không cho chỉnh giờ trong REAL TIME
    if(state.timeMode === "realtime"){
      toast("Hãy chuyển sang SIMULATION để chỉnh thời gian.");
      return;
    }

    const val = $("#setTimeInput").value;

    if(!val) return;

    const nextDate = new Date(val);

    await ensurePlanForDate(nextDate);

    setSimTime(nextDate);

    saveState();

    toast("Đã cập nhật thời gian mô phỏng.");
  });


  /*
    ================================================
    RESET SIMULATION
    ================================================
  */

 $("#resetSimBtn").addEventListener("click", ()=>{

  if(!confirm(
    "Reset thời gian mô phỏng về đầu ca? Lịch sử sản xuất thực tế sẽ được giữ nguyên."
  )) return;


  /*
    Chỉ reset VIEW của Simulation.
    Không đụng vào entryLog thực tế.
  */

  simulationViewLog = [];
  simulationViewConsumedMap = {};


  if(state.timeMode === "realtime"){

    state.simTime =
      new Date().toISOString();

  }else{

    state.simTime =
      getAnchor(
        state.config
      ).toISOString();

  }


  state.currentTick = 0;


  recompute();
  renderAll();

  saveState();


  toast(
    "Đã reset thời gian mô phỏng."
  );

});

  // settings modal
  $("#btnSettings").addEventListener("click", openSettings);
  $("#addBreakBtn").addEventListener("click", ()=>{
    const breaks = collectBreaksFromForm();
    breaks.push({start:"00:00", end:"00:00"});
    renderBreaksList(breaks);
  });
  $("#addHolidayBtn").addEventListener("click", ()=>{
    const val = $("#newHolidayDate").value;
    if(!val) return;
    if(!holidayDraft.includes(val)) holidayDraft.push(val);
    $("#newHolidayDate").value = "";
    renderHolidaysList();
  });
  // keep UPH <-> takt linked live
  $("#uphInput").addEventListener("input", ()=>{
    const uph = parseFloat($("#uphInput").value);
    if(uph>0) $("#taktInput").value = (3600/uph).toFixed(1);
  });
  $("#taktInput").addEventListener("input", ()=>{
    const takt = parseFloat($("#taktInput").value);
    if(takt>0) $("#uphInput").value = (3600/takt).toFixed(1);
  });
  $("#saveSettingsBtn").addEventListener("click", ()=>{
    const hasHistory = state.entryLog.length>0;
    if(hasHistory && !confirm("Chuyền đã có lịch sử sản xuất. Đổi cấu hình có thể làm lệch dữ liệu đã ghi nhận trước đó. Vẫn lưu?")) return;
    state.config.capTrim = Math.max(1, parseInt($("#capTrim").value,10)||state.config.capTrim);
    state.config.capChassis = Math.max(1, parseInt($("#capChassis").value,10)||state.config.capChassis);
    state.config.capFinal = Math.max(1, parseInt($("#capFinal").value,10)||state.config.capFinal);
    state.config.uph = parseFloat($("#uphInput").value)||state.config.uph;
    state.config.takt = parseFloat($("#taktInput").value)||state.config.takt;
    state.config.lineStartDate = $("#lineStartDate").value || state.config.lineStartDate;
    state.config.shiftStart = $("#shiftStart").value || state.config.shiftStart;
    state.config.shiftEnd = $("#shiftEnd").value || state.config.shiftEnd;
    state.config.breaks = collectBreaksFromForm().filter(b=>b.start && b.end);
    state.config.holidays = holidayDraft.slice();
    dayIndexReset();
    recompute();
    renderAll(); saveState();
    closeModal("settingsModal");
    toast("Đã lưu cấu hình.");
  });
// =====================================================
// KHSX IMPORT
// =====================================================

if($("#btnImportPlan")){

  $("#btnImportPlan").addEventListener(
    "click",
    ()=>{
      resetPlanImportUI();
      openModal("planImportModal");
    }
  );
}


if($("#planFileInput")){

  $("#planFileInput").addEventListener(
    "change",
    e=>{
      if(e.target.files[0]){
        handleProductionPlanFile(
          e.target.files[0]
        );
      }
    }
  );
}


if($("#planSheetSelect")){

  $("#planSheetSelect").addEventListener(
    "change",
    e=>{

      try{

        parseProductionPlanSheet(
          e.target.value
        );

        renderPlanPreview();

        $("#planImportInfo")
          .textContent =
          `KHSX tháng ${planImportCtx.planMonth} · ` +
          `${planImportCtx.parsedDays.length} ngày · ` +
          `Working Hours × UPH`;

      }catch(err){

        toast(
          err.message ||
          "Không đọc được sheet KHSX."
        );
      }
    }
  );
}


if($("#planImportConfirmBtn")){

  $("#planImportConfirmBtn")
    .addEventListener(
      "click",
      saveProductionPlan
    );
}
  // import modal
  $("#btnImport").addEventListener("click", ()=>{ resetImportUI(); openModal("importModal"); });
  $("#fileInput").addEventListener("change", e=>{ if(e.target.files[0]) handleFile(e.target.files[0]); });
  $("#downloadTemplateBtn").addEventListener("click", downloadTemplate);
  $("#orientationSelect").addEventListener("change", ()=>{ if(importCtx.rawRows.length) buildMappingGrid(); });
  $("#sheetSelect").addEventListener("change", e=>{ parseSheet(e.target.value); renderPreviewTable(); buildMappingGrid(); });
  $("#importConfirmBtn").addEventListener("click", confirmImport);

  $("#btnImport").addEventListener("click", fillReplaceOptions);

  // add-lot modal
  $("#btnAddLot").addEventListener("click", ()=>{
    $("#newLotCode").value=""; $("#newLotModel").value=""; $("#newLotSpec").value=""; $("#newLotQty").value=30;
    openModal("addLotModal");
  });
  $("#confirmAddLotBtn").addEventListener("click", ()=>{
    const code = $("#newLotCode").value.trim();
    const qty = Math.max(1, parseInt($("#newLotQty").value,10)||0);
    if(!code){ toast("Vui lòng nhập mã lot."); return; }
    const lot = {id:state.nextId++, code, model:$("#newLotModel").value.trim(), spec:$("#newLotSpec").value.trim(), originalQty:qty};
    if($("#newLotPos").value==="start") state.lots.unshift(lot); else state.lots.push(lot);
    closeModal("addLotModal");
    renderAll(); saveState();
    toast(`Đã thêm lot ${code} (${qty} xe).`);
  });

  $("#btnClearQueue").addEventListener("click", ()=>{
    const remaining = state.lots.filter(l=>(l.originalQty-(state.consumedMap[l.id]||0))>0);
    if(!canModifyQueue()){ toast("Chuyển về thời gian thực để xoá hàng đợi."); return; }
    if(!remaining.length){ toast("Hàng đợi đã trống."); return; }
    if(!confirm(`Xoá toàn bộ ${remaining.length} lot chưa vào chuyền khỏi hàng đợi?`)) return;
    remaining.forEach(lot=>{
      const consumed = state.consumedMap[lot.id]||0;
      if(consumed===0) state.lots = state.lots.filter(l=>l.id!==lot.id);
      else lot.originalQty = consumed;
    });
    renderAll(); saveState();
    toast("Đã xoá hàng đợi.");
  });

  // generic modal close
  $$(".modal-close").forEach(btn=>{
    btn.addEventListener("click", ()=>closeModal(btn.dataset.close));
  });
  $$(".modal-overlay").forEach(ov=>{
    ov.addEventListener("click", e=>{ if(e.target===ov) ov.classList.remove("open"); });
  });


}

document.addEventListener("DOMContentLoaded", init);
})();
