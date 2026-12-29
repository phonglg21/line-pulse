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
  document.querySelector(".topbar-actions").appendChild(btn);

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

  const month =
    monthNumberFromText(title) ||
    monthNumberFromText(sheetName);

  if(!month){

    throw new Error(
      "Không xác định được tháng trong file KHSX."
    );
  }

  // Chỉ tin năm viết LIỀN tên tháng (vd "January 2027"),
  // không lấy năm của ngày lập/ngày sửa nằm chỗ khác.
  const name =
    ["january","february","march","april","may","june","july",
     "august","september","october","november","december"][month-1];

  const near =
    new RegExp(`\\b${name}\\b[\\s,.\\-_/']*(20\\d{2})\\b|\\b(20\\d{2})[\\s,.\\-_/]*${name}\\b`, "i");

  const found =
    title.match(near) ||
    String(sheetName || "").match(near);

  let year;

  if(found){
    year = Number(found[1] || found[2]);
  }else{
    // Không ghi năm: lấy năm đưa tháng này về gần hôm nay nhất
    // (tháng 1 nhập vào tháng 12/2026 -> 2027).
    const now = new Date();
    const diff = month - (now.getMonth()+1);
    year = now.getFullYear() + (diff < -6 ? 1 : diff > 6 ? -1 : 0);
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
// File xuất từ phần mềm khác có thể chỉ có công thức SUM mà không
// lưu sẵn kết quả: tự cộng lại, nếu không sản lượng sẽ thành 0.
function sumFormulaValue(ws, addr){
  const f = ws[addr]?.f;
  const m = f && /^SUM\(([A-Z0-9$:,]+)\)$/i.exec(f);
  if(!m) return null;
  let total = 0;
  for(const part of m[1].split(",")){
    const range = XLSX.utils.decode_range(part.replace(/\$/g,""));
    for(let r=range.s.r; r<=range.e.r; r++){
      for(let c=range.s.c; c<=range.e.c; c++){
        const a = XLSX.utils.encode_cell({r,c});
        const v = ws[a]?.v;
        if(typeof v === "number") total += v;
        else if(ws[a]?.f) total += sumFormulaValue(ws, a) || 0;
      }
    }
  }
  return total;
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

  const qtyAddr = (() => {
    const o = XLSX.utils.decode_range(ws["!ref"]).s;
    return XLSX.utils.encode_cell({r:o.r+qtyRow, c:o.c+c});
  })();

  let rawQty =
    rows[qtyRow]?.[c];

  // Ô công thức chưa có kết quả được đọc là ô rỗng (t = "z").
  if(ws[qtyAddr]?.f && (ws[qtyAddr].t === "z" || rawQty === "")){
    rawQty = sumFormulaValue(ws, qtyAddr);
  }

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
          {type:"array", sheetStubs:true}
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
          `Sản lượng theo file`;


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


async function fetchLatestPlanMonth(month){

  const { data:plans, error } =
    await supabaseClient
      .from("production_plans")
      .select("id,plan_month,version,status,created_at,updated_at")
      .eq("plan_month", `${month}-01`)
      .order("version", {ascending:false});

  if(error) throw error;

  // Bỏ qua phiên bản trống (lưu bị đứt giữa chừng).
  for(const plan of plans || []){

    const { data:days, error:e2 } =
      await supabaseClient
        .from("production_plan_days")
        .select("work_date,working_hours,planned_qty")
        .eq("plan_id", plan.id)
        .order("work_date", {ascending:true});

    if(e2) throw e2;

    if(days?.length){
      return { ...plan, days:daysToPlanMap(days) };
    }
  }

  return null;
}

// Số phiên bản lớn nhất, tính cả phiên bản trống.
async function maxPlanVersion(month){
  const { data, error } =
    await supabaseClient
      .from("production_plans")
      .select("version")
      .eq("plan_month", `${month}-01`)
      .order("version", {ascending:false})
      .limit(1);
  if(error) throw error;
  return Number(data?.[0]?.version) || 0;
}

// Lưu lỗi: xoá phiên bản dở dang và trả bản cũ về trạng thái trước đó.
// Trả về false nếu chính bước này cũng lỗi (ví dụ đang mất mạng).
async function undoPlanSave(newId, previous){
  try{
    if(newId){
      const { error } = await supabaseClient
        .from("production_plans").delete().eq("id", newId);
      if(error) throw error;
    }
    if(previous){
      const { error } = await supabaseClient
        .from("production_plans")
        .update({ status:previous.status })
        .eq("id", previous.id);
      if(error) throw error;
    }
    return true;
  }catch(e){
    console.error("KHSX undo error:", e);
    return false;
  }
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

  const noQty =
    planImportCtx.parsedDays
      .filter(d => d.working_hours > 0 && !(d.planned_qty > 0));

  if(noQty.length && !confirm(
    `${noQty.length} ngày có giờ làm nhưng sản lượng = 0, chuyền sẽ đứng im vào các ngày đó. Vẫn lưu?`
  )){
    return;
  }

  const today =
    new Date();

  const currentMonth =
    monthKey(today);

  const todayYmd =
    fmtYMD(today);


  // Ghi nhớ để hoàn tác nếu lưu dở dang.
  let undo = null;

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
      await maxPlanVersion(month) + 1;


    /*
      Archive TẤT CẢ các bản đang "current" của
      đúng tháng này — không chỉ đúng 1 dòng "previous"
      (version cao nhất). Nếu vì lý do gì đó có sẵn
      nhiều hơn 1 dòng "current" bị lạc trôi từ trước,
      cách archive theo "previous.id" cũ sẽ bỏ sót,
      khiến lần insert bản mới bị chặn bởi ràng buộc
      "chỉ 1 current / tháng" (production_plans_one_current_per_month_uq).
    */

    undo = { newId:null, previous };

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

    undo.newId = plan.id;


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

    // Đã lưu đủ, không hoàn tác nữa.
    undo = null;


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

    if(undo){
      const restored = await undoPlanSave(undo.newId, undo.previous);
      alert(
        "Chưa lưu được KHSX: " + (e.message || "lỗi không rõ") +
        (restored
          ? "\n\nKế hoạch cũ được giữ nguyên. Hãy thử lại."
          : "\n\nHãy kiểm tra mạng rồi nhập lại file.")
      );
    }else{
      toast(e.message || "Không thể lưu KHSX.");
    }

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

// Tên hiển thị ở bảng bên phải: "Model Mã lot".
function lotLabel(lot){
  return [lot.model, lot.code].filter(Boolean).join(" ");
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
  addButton("simBtn", "⏱ Mô phỏng ▾", $(".tb-left"), ()=>document.body.classList.toggle("sim-open"));

  // Toàn màn hình như F11, giữ nguyên giao diện.
  addButton("tvBtn", "⛶ Toàn màn hình", $(".tb-right"), ()=>{
    const root = document.documentElement;
    if(document.fullscreenElement) document.exitFullscreen();
    else if(root.requestFullscreen) root.requestFullscreen().catch(()=>toast("Không bật được toàn màn hình."));
    else toast("Trình duyệt này không hỗ trợ toàn màn hình.");
  });
  document.addEventListener("fullscreenchange", ()=>{
    $("#tvBtn").textContent = document.fullscreenElement ? "✕ Thoát toàn màn hình" : "⛶ Toàn màn hình";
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
  document.querySelector(".topbar-actions").appendChild(btn);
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

/* =========================================================
   GIAO DIỆN CHỦ ĐỀ NGÀY LỄ
   - Ảnh nền: themes/<mã chủ đề>.webp (2400×440). Muốn dùng ảnh
     chụp riêng chỉ cần thay file cùng tên.
   - Banner: hiệu ứng theo dịp (canvas riêng, không đè số liệu).
   - Toàn trang: lớp hạt rơi/bay nhẹ, không chặn chuột.
   ========================================================= */
const THEME_ASSET_VERSION = "3";

// Lớp mây / sương trôi: màu "r,g,b" và độ đậm.
const MIST = {
  noel:["200,215,255",.16], newyear:["255,190,110",.15], spring:["255,235,245",.22],
  summer:["255,255,255",.16], autumn:["255,200,140",.18], winter:["215,238,255",.2],
  party:["220,150,255",.14], vn304:["255,200,110",.13], vn29:["255,200,110",.13],
  halloween:["185,140,230",.24], trungthu:["185,190,255",.18]
};
// Quầng sáng "thở" tại điểm nhấn, theo toạ độ ảnh 2400×440.
const HALO = {
  noel:[1790,105,"255,240,200",190], newyear:[1200,440,"255,170,70",420],
  spring:[1520,250,"255,240,200",300], summer:[1560,160,"255,230,130",300],
  autumn:[1500,250,"255,205,120",320], winter:[1200,110,"120,240,210",340],
  party:[1200,380,"255,110,200",380], vn304:[1200,440,"255,205,90",420],
  vn29:[1200,220,"255,205,90",340], halloween:[1660,150,"255,170,60",280],
  trungthu:[1640,165,"255,220,120",330]
};

// Rê chuột thì các lớp xê dịch khác nhau, tạo chiều sâu.
function setupParallax(){
  if(setupParallax.done || REDUCED_MOTION() || !window.matchMedia?.("(pointer:fine)").matches) return;
  setupParallax.done = true;
  window.addEventListener("pointermove", e=>{
    const hero = $("#themeTitle");
    if(!hero) return;
    hero.style.setProperty("--mx", (e.clientX / window.innerWidth * 2 - 1).toFixed(3));
    hero.style.setProperty("--my", Math.max(-1, Math.min(1, e.clientY / window.innerHeight * 2 - 1)).toFixed(3));
  }, {passive:true});
}

// Tiêu đề trên banner.
const TITLES = {
  noel:      { text:"Merry Christmas",       sub:"Giáng sinh an lành" },
  newyear:   { text:"Chúc Mừng Năm Mới",     sub:"Cung Chúc Tân Xuân · Vạn Sự Như Ý" },
  spring:    { text:"Xuân Rực Rỡ",           sub:"Let Happiness Bloom" },
  summer:    { text:"Chào Hè Sôi Động",      sub:"	Enjoy the Little Sunshine" },
  autumn:    { text:"Thu Dịu Dàng",          sub:"A Little Cozy, A Lot of Love" },
  winter:    { text:"Đông Ấm Áp",            sub:"Warm Hearts, Cozy Moments" },
  party:     { text:"Happy New Year",        sub:"Chào năm mới" },
  vn304:     { text:"Mừng Ngày 30/4 – 1/5",  sub:"Giải phóng miền Nam · Quốc tế Lao động" },
  vn29:      { text:"Mừng Quốc Khánh 2/9",   sub:"Độc lập – Tự do – Hạnh phúc" },
  halloween: { text:"Happy Halloween",       sub:"Trick or Treat" },
  trungthu:  { text:"Vui Tết Trung Thu",     sub:"Trăng tròn đoàn viên" }
};

// Múa lân + ông Địa (SVG) đứng trên banner Trung Thu.
function lionDanceSvg(){
  const c=(x,y,r,f)=>`<circle cx="${x}" cy="${y}" r="${r}" fill="${f}"/>`;
  const p=(d,f,e="")=>`<path d="${d}" fill="${f}" ${e}/>`;
  const line=(d,col,w)=>p(d,"none",`stroke="${col}" stroke-width="${w}" stroke-linecap="round"`);
  const lantern=(x,y)=>`<ellipse cx="${x}" cy="${y+22}" rx="21" ry="18" fill="#e3262d"/><ellipse cx="${x}" cy="${y+22}" rx="9" ry="18" fill="none" stroke="#ffcf5a" stroke-width="1.5"/><rect x="${x-11}" y="${y}" width="22" height="6" rx="2" fill="#f2c14e"/><rect x="${x-11}" y="${y+38}" width="22" height="6" rx="2" fill="#f2c14e"/>${line(`M${x-5} ${y+44}v14M${x} ${y+44}v18M${x+5} ${y+44}v14`,"#f2c14e",2)}`;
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
}

const REDUCED_MOTION = () =>
  !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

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

  const box = document.createElement("div");
  box.id = "themeTitle";
  box.className = "theme-hero";
  const image = name => `style="background-image:url('themes/${name}.webp?v=${THEME_ASSET_VERSION}')"`;
  const [mist, strength] = MIST[key] || ["255,255,255", .15];
  box.style.setProperty("--mist", `rgba(${mist},${strength})`);
  box.innerHTML =
    `<div class="theme-hero__img" ${image(key)}></div>` +
    `<div class="theme-hero__mist"></div><div class="theme-hero__mist theme-hero__mist--near"></div>` +
    `<div class="theme-hero__front" ${image(key + "-front")}></div>` +
    (key === "trungthu" ? `<div class="theme-hero__lion">${lionDanceSvg()}</div>` : "") +
    `<div class="theme-hero__text">
       <div class="theme-hero__title" role="heading" aria-level="2">${info.text}</div>
       <div class="theme-hero__sub">${info.sub}</div>
     </div>`;
  top.parentNode.insertBefore(box, top);
  startHeroCanvas(box, key);
  setupParallax();
}

/* ---------- hình hạt vẽ sẵn (sprite) ---------- */
const PETAL_COLORS = { spring:["#ff9fc0","#ffd3e1","#ff6f9f"], newyear:["#ff8fb1","#ffd21f","#ffb3c8"] };
const LEAF_COLORS = ["#ffb02e","#f0641c","#d93a1a","#ffd45a"];
const PARTY_COLORS = ["#ff5a8a","#ffd23f","#4ea8ff","#d77bff","#3ddc84","#ff9f43"];

function makeSprite(size, draw){
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d");
  g.translate(size/2, size/2);
  g.scale(size/64, size/64);
  draw(g);
  return c;
}
const glowSprite = rgb => makeSprite(64, g => {
  const r = g.createRadialGradient(0,0,0,0,0,32);
  r.addColorStop(0,"rgba(255,255,255,1)");
  r.addColorStop(.22,`rgba(${rgb},.9)`);
  r.addColorStop(1,`rgba(${rgb},0)`);
  g.fillStyle = r; g.fillRect(-32,-32,64,64);
});
function shapeSprite(color, points){
  return makeSprite(64, g => {
    const shade = g.createLinearGradient(-26,-26,26,26);
    shade.addColorStop(0,"rgba(255,255,255,.55)");
    shade.addColorStop(.45,"rgba(255,255,255,0)");
    shade.addColorStop(1,"rgba(0,0,0,.28)");
    g.beginPath();
    points(g);
    g.closePath();
    g.fillStyle = color; g.fill();
    g.fillStyle = shade; g.fill();
  });
}
const petalShape = g => { g.moveTo(0,28); g.bezierCurveTo(-30,8,-24,-28,-7,-26); g.lineTo(0,-17); g.lineTo(7,-26); g.bezierCurveTo(24,-28,30,8,0,28); };
const leafShape = g => [[0,-30],[8,-12],[26,-18],[18,0],[30,8],[10,12],[2,30],[-2,30],[-10,12],[-30,8],[-18,0],[-26,-18],[-8,-12]]
  .forEach(([x,y],i)=> i ? g.lineTo(x,y) : g.moveTo(x,y));
const starShape = g => { for(let i=0;i<10;i++){ const a=i*Math.PI/5-Math.PI/2, r=i%2?11.5:30; g.lineTo(Math.cos(a)*r, Math.sin(a)*r); } };
const confettiShape = g => g.rect(-24,-12,48,24);
const batShape = g => [[0,-8],[5,-16],[8,-6],[31,-18],[25,-2],[29,12],[18,3],[13,14],[7,5],[0,15],[-7,5],[-13,14],[-18,3],[-29,12],[-25,-2],[-31,-18],[-8,-6],[-5,-16]]
  .forEach(([x,y])=>g.lineTo(x,y));
const bubbleSprite = () => makeSprite(64, g => {
  g.strokeStyle = "rgba(225,248,255,.9)"; g.lineWidth = 3;
  g.beginPath(); g.arc(0,0,27,0,Math.PI*2); g.stroke();
  g.fillStyle = "#fff"; g.beginPath(); g.arc(-10,-10,6,0,Math.PI*2); g.fill();
});
const skyLanternSprite = () => makeSprite(96, g => {
  const halo = g.createRadialGradient(0,4,0,0,4,32);
  halo.addColorStop(0,"rgba(255,180,70,.7)"); halo.addColorStop(1,"rgba(255,120,40,0)");
  g.fillStyle = halo; g.fillRect(-32,-32,64,64);
  const body = g.createLinearGradient(0,-18,0,18);
  body.addColorStop(0,"#e0461f"); body.addColorStop(1,"#ffe39a");
  g.fillStyle = body;
  g.beginPath(); g.moveTo(-9,-17); g.quadraticCurveTo(0,-23,9,-17); g.lineTo(13,13); g.lineTo(-13,13); g.fill();
  g.fillStyle = "#7a2a10"; g.fillRect(-13,13,26,3);
});

// [các hình, số hạt, cỡ nhỏ, cỡ lớn, tốc độ rơi (âm = bay lên), xoay]
function particleSet(key){
  const snow = () => [glowSprite("215,232,255")];
  switch(key){
    case "noel":      return [snow(), 70, 4, 15, .05, false];
    case "winter":    return [snow(), 100, 4, 17, .07, false];
    case "spring":    return [PETAL_COLORS.spring.map(c=>shapeSprite(c,petalShape)), 34, 9, 19, .05, true];
    case "newyear":   return [PETAL_COLORS.newyear.map(c=>shapeSprite(c,petalShape)), 30, 9, 18, .05, true];
    case "autumn":    return [LEAF_COLORS.map(c=>shapeSprite(c,leafShape)), 24, 14, 28, .065, true];
    case "summer":    return [[bubbleSprite()], 22, 7, 22, -.05, false];
    case "party":     return [PARTY_COLORS.map(c=>shapeSprite(c,confettiShape)), 46, 7, 14, .085, true];
    case "vn304":
    case "vn29":      return [["#ffde00","#ffc94a"].map(c=>shapeSprite(c,starShape)), 24, 8, 19, .045, true];
    case "halloween": return [[glowSprite("255,140,40"), glowSprite("170,110,255")], 28, 5, 13, -.03, false];
    case "trungthu":  return [[glowSprite("255,215,90")], 30, 5, 13, -.02, false];
    default:          return [snow(), 30, 5, 12, .05, false];
  }
}

const rnd = (a,b) => a + Math.random()*(b-a);

function makeParticles(key, ratio){
  const [images, count, small, big, speed, spin] = particleSet(key);
  const list = Array.from({length:Math.max(6, Math.round(count*ratio))}, (_,i) => {
    const depth = Math.random();   // xa nhỏ và chậm, gần to và nhanh
    return { x:Math.random(), y:Math.random(), depth, size:small + (big-small)*depth,
      v:speed*(.55+depth*.9), phase:rnd(0,6.3), img:images[i % images.length] };
  });
  return (ctx, w, h, t, dt, alpha) => {
    const travel = dt * Math.min(1, 700/h);
    list.forEach(f=>{
      f.y = (f.y + f.v*travel + 1) % 1;
      const x = f.x*w + Math.sin(t*(.5+f.depth*.5) + f.phase)*(10+f.depth*24);
      const y = f.y*(h+60) - 30;
      ctx.globalAlpha = alpha*(.45 + f.depth*.55);
      if(!spin){ ctx.drawImage(f.img, x-f.size/2, y-f.size/2, f.size, f.size); return; }
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(t*(.6+f.depth) + f.phase);
      ctx.scale(1, .25 + .75*Math.abs(Math.cos(t*1.7 + f.phase)));
      ctx.drawImage(f.img, -f.size/2, -f.size/2, f.size, f.size);
      ctx.restore();
    });
    ctx.globalAlpha = 1;
  };
}

// Vòng lặp chung 30 khung/giây; tự dừng khi canvas bị gỡ.
function runCanvas(canvas, maxRatio, frame){
  const ctx = canvas.getContext("2d");
  let last = 0;
  const loop = ts => {
    if(!canvas.isConnected) return;
    requestAnimationFrame(loop);
    if(ts - last < 33) return;
    const dt = Math.min(.1, (ts - (last || ts)) / 1000);
    last = ts;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if(!w || !h || canvas.dataset.offscreen) return;
    const ratio = Math.min(maxRatio, window.devicePixelRatio || 1);
    const pw = Math.round(w*ratio), ph = Math.round(h*ratio);
    if(canvas.width !== pw || canvas.height !== ph){ canvas.width = pw; canvas.height = ph; }
    ctx.setTransform(ratio,0,0,ratio,0,0);
    ctx.clearRect(0,0,w,h);
    frame(ctx, w, h, ts/1000, dt);
  };
  requestAnimationFrame(loop);
}

function makeFireworks(colors){
  const sprites = colors.map(glowSprite);
  let sparks = [], rockets = [], next = 0;
  return (ctx, w, h, t, dt) => {
    if(t > next){
      next = t + rnd(.6,1.4);
      // Nổ ở hai bên, chừa khoảng giữa cho tiêu đề.
      const x = (Math.random()<.5 ? rnd(.1,.32) : rnd(.68,.9))*w;
      rockets.push({x, y:h, ty:rnd(.18,.5)*h, c:Math.floor(rnd(0,colors.length))});
    }
    ctx.globalCompositeOperation = "lighter";
    rockets = rockets.filter(r=>{
      r.y -= h*1.5*dt;
      ctx.globalAlpha = .9;
      ctx.drawImage(sprites[r.c], r.x-5, r.y-5, 10, 10);
      ctx.drawImage(sprites[r.c], r.x-3, r.y+5, 6, 18);
      if(r.y > r.ty) return true;
      const power = h*.5;
      for(let i=0;i<54;i++){
        const a = i/54*Math.PI*2, v = power*(i%3 ? rnd(.8,1) : rnd(.35,.6));
        sparks.push({x:r.x, y:r.y, vx:Math.cos(a)*v, vy:Math.sin(a)*v, life:1, c:r.c});
      }
      return false;
    });
    sparks = sparks.filter(p => (p.life -= dt*.75) > 0);
    sparks.forEach(p=>{
      const drag = Math.pow(.2, dt);
      p.vx *= drag; p.vy = p.vy*drag + h*.22*dt;
      p.x += p.vx*dt; p.y += p.vy*dt;
      ctx.globalAlpha = p.life;
      ctx.strokeStyle = `rgb(${colors[p.c]})`;
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x - p.vx*.07, p.y - p.vy*.07); ctx.stroke();
      ctx.drawImage(sprites[p.c], p.x-5, p.y-5, 10, 10);
    });
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  };
}

// Bóng xe tuần lộc của ông già Noel, vẽ bằng đường nét.
const sleighSprite = () => {
  const c = document.createElement("canvas");
  c.width = 420; c.height = 110;
  const g = c.getContext("2d");
  g.fillStyle = g.strokeStyle = "#ffe7ad";
  g.shadowColor = "rgba(255,210,120,.9)"; g.shadowBlur = 9;
  g.lineCap = "round";
  const line = (d,w) => { g.lineWidth = w; g.stroke(new Path2D(d)); };
  // xe, túi quà và ông già Noel
  g.fill(new Path2D("M22 58Q18 84 52 84H106Q126 82 124 62L112 68H48Q34 68 36 52Z"));
  line("M14 94H112Q132 94 130 78M46 84V94M98 84V94", 4);
  g.beginPath(); g.arc(52,54,15,0,7); g.fill();
  g.beginPath(); g.arc(84,48,13,0,7); g.fill();
  g.beginPath(); g.arc(87,30,8,0,7); g.fill();
  g.fill(new Path2D("M80 27Q84 10 100 16Q92 18 95 28Z"));
  line("M92 46Q130 50 176 50L256 48L336 46", 1.5);
  // ba tuần lộc
  [[176,54],[256,52],[336,50]].forEach(([x,y])=>{
    g.beginPath(); g.ellipse(x+24,y,22,9,-.08,0,7); g.fill();
    line(`M${x+40} ${y-4}L${x+52} ${y-19}`, 8);
    g.beginPath(); g.ellipse(x+57,y-21,9,5,.35,0,7); g.fill();
    line(`M${x+52} ${y-25}q-6 -14 -16 -15M${x+47} ${y-35}l2 -9M${x+55} ${y-26}q2 -13 13 -18M${x+59} ${y-36}l10 -2`, 2.2);
    line(`M${x+36} ${y+5}l14 12 12 -4M${x+30} ${y+6}l6 18M${x+10} ${y+5}l-14 14-12 -2M${x+16} ${y+6}l-2 20M${x+2} ${y-4}l-8 -7`, 3.2);
  });
  return c;
};

function heroEffects(key){
  const particles = makeParticles(key, .7);
  const extras = [];
  // Đổi toạ độ trên ảnh gốc 2400×440 sang toạ độ canvas (khớp background-size:cover).
  const mapper = (w,h) => {
    const s = Math.max(w/2400, h/440);
    return { s, x:v => (w - 2400*s)/2 + v*s, y:v => (h - 440*s)/2 + v*s };
  };
  const twinkle = (points, rgb, size) => {
    const img = glowSprite(rgb);
    extras.push((ctx,w,h,t) => {
      const m = mapper(w,h);
      ctx.globalCompositeOperation = "lighter";
      points.forEach(([x,y],i)=>{
        ctx.globalAlpha = Math.max(0, Math.sin(t*2.4 + i*2.17));
        const r = size*m.s;
        ctx.drawImage(img, m.x(x)-r, m.y(y)-r, r*2, r*2);
      });
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    });
  };
  const flyers = (img, count, size, speed, top, range) => {
    const list = Array.from({length:count},()=>({p:Math.random(), y:rnd(0,1), k:rnd(.6,1.2), f:rnd(0,6)}));
    extras.push((ctx,w,h,t,dt) => list.forEach(b=>{
      b.p = (b.p + speed*b.k*dt) % 1;
      const s = size*b.k;
      ctx.save();
      ctx.translate(b.p*(w+100)-50, h*(top + b.y*range) + Math.sin(t*2 + b.f)*9);
      ctx.scale(.55 + .45*Math.abs(Math.sin(t*7 + b.f)), 1);
      ctx.drawImage(img, -s/2, -s/2, s, s);
      ctx.restore();
    }));
  };
  const rising = (img, count, small, big) => {
    const list = Array.from({length:count},()=>({x:Math.random(), y:Math.random(), k:Math.random(), f:rnd(0,6)}));
    extras.push((ctx,w,h,t,dt) => list.forEach(l=>{
      l.y = (l.y - (.035 + l.k*.04)*dt + 1) % 1;
      const s = small + (big-small)*l.k;
      ctx.globalAlpha = Math.min(1, l.y*3) * .95;
      ctx.drawImage(img, l.x*w + Math.sin(t*.6 + l.f)*14 - s/2, l.y*(h+s) - s/2, s, s);
      ctx.globalAlpha = 1;
    }));
  };

  if(key === "noel"){
    const lights = [];
    for(let row=0;row<5;row++){
      const y = 349 - row*58, half = 112 - row*20;
      for(let i=1;i<22;i+=3) lights.push([290 - half + i/22*half*2, y + Math.sin(i/22*Math.PI)*20]);
    }
    twinkle(lights, "255,230,150", 17);
    twinkle([[290,73]], "255,225,120", 75);
    const sleigh = sleighSprite();
    extras.push((ctx,w,h,t) => {
      const width = Math.min(280, Math.max(160, w*.18));
      const p = (t % 20) / 20;
      ctx.drawImage(sleigh, p*(w + width*2) - width, h*(.2 - Math.sin(p*Math.PI)*.12), width, width*110/420);
    });
  }else if(["newyear","party","vn304","vn29"].includes(key)){
    const colors = key === "party"
      ? ["255,100,180","100,200,255","255,215,90","200,130,255","130,255,190"]
      : ["255,215,90","255,120,100","255,240,190"];
    extras.push(makeFireworks(colors));
  }else if(key === "spring"){
    ["#ff9f1c","#3aa8ff","#ff5c9d"].forEach(color =>
      flyers(shapeSprite(color, g => { g.moveTo(0,0); g.bezierCurveTo(8,-34,40,-26,22,-2); g.bezierCurveTo(36,10,14,28,0,6); g.bezierCurveTo(-14,28,-36,10,-22,-2); g.bezierCurveTo(-40,-26,-8,-34,0,0); }), 2, 24, .025, .3, .45));
  }else if(key === "summer"){
    const glints = Array.from({length:40},(_,i)=>[1560 + rnd(-150,150)*(.3 + i/40), 275 + i*3]);
    twinkle(glints, "255,245,190", 12);
    const gull = makeSprite(64, g => { g.strokeStyle="#fff"; g.lineWidth=4; g.lineCap="round"; g.stroke(new Path2D("M-28 6Q-14 -12 0 4Q14 -12 28 6")); });
    flyers(gull, 4, 34, .03, .12, .3);
  }else if(key === "autumn"){
    twinkle(Array.from({length:30},()=>[rnd(1200,1800), rnd(120,330)]), "255,210,120", 9);
  }else if(key === "winter"){
    twinkle(Array.from({length:45},()=>[rnd(0,2400), rnd(10,200)]), "200,235,255", 10);
  }else if(key === "halloween"){
    flyers(shapeSprite("#10061a", batShape), 7, 40, .06, .1, .5);
    twinkle([[244,375],[364,402],[2045,378],[2160,402]], "255,170,40", 50);
  }else if(key === "trungthu"){
    rising(skyLanternSprite(), 9, 34, 72);
  }
  if(HALO[key]){
    const [hx, hy, rgb, size] = HALO[key];
    const img = glowSprite(rgb);
    extras.unshift((ctx,w,h,t) => {
      const m = mapper(w,h), r = size*m.s*(1 + .08*Math.sin(t*.9));
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = .2 + .08*Math.sin(t*.9);
      ctx.drawImage(img, m.x(hx)-r, m.y(hy)-r, r*2, r*2);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "source-over";
    });
  }
  return (ctx,w,h,t,dt) => {
    extras.forEach(draw => draw(ctx,w,h,t,dt));
    particles(ctx,w,h,t,dt,.9);
  };
}

function startHeroCanvas(hero, key){
  const canvas = document.createElement("canvas");
  if(!canvas.getContext || !canvas.getContext("2d") || REDUCED_MOTION()) return;
  canvas.className = "theme-hero__fx";
  hero.appendChild(canvas);
  // Cuộn qua banner thì ngừng vẽ cho nhẹ máy.
  if(window.IntersectionObserver){
    new IntersectionObserver(([entry])=>{
      if(entry.isIntersecting) delete canvas.dataset.offscreen;
      else canvas.dataset.offscreen = "1";
    }).observe(canvas);
  }
  runCanvas(canvas, 1.5, heroEffects(key));
}

// Lớp hạt nhẹ phủ toàn trang (thưa và mờ để không che số liệu).
function startThemeCanvas(fx, key){
  const canvas = document.createElement("canvas");
  if(!canvas.getContext || !canvas.getContext("2d") || REDUCED_MOTION()) return;
  fx.appendChild(canvas);
  const particles = makeParticles(key, window.innerWidth < 700 ? .2 : .42);
  runCanvas(canvas, 1, (ctx,w,h,t,dt) => particles(ctx,w,h,t,dt,.6));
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
  document.querySelector(".topbar-actions").appendChild(select);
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
    if(!lots.has(e.lotId)) lots.set(e.lotId, {code:e.code, model:e.model, first:e.entryTime, last:e.entryTime, count:0});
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
      swatch(o.code) + escapeHtml(lotLabel(o)),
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
      row.innerHTML = `<span class="lot">${swatch(f.code)}${escapeHtml(lotLabel(f))}</span><span class="time">~${fmtTime(f.lastExit)}</span><span class="qty">${f.count} xe</span>`;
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
      row.innerHTML = `<span class="lot">${swatch(f.code)}${escapeHtml(lotLabel(f))}</span><span class="time">${fmtTime(f.lastExit)}</span><span class="qty">${f.count} xe</span>`;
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
  document.querySelector(".topbar-actions").appendChild(btn);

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

function ensureGuideUI(){
  const timebar = document.querySelector(".timebar");
  if(!timebar || $("#guideBtn")?.dataset.ready) return;

  // Nội dung nằm trong index.html (#guideModal).
  const btn = document.createElement("button");
  btn.id = "guideBtn";
  btn.type = "button";
  btn.className = "btn btn--ghost";
  btn.dataset.ready = "1";
  btn.textContent = "❓ Hướng dẫn";
  btn.addEventListener("click", ()=>openModal("guideModal"));
  document.querySelector(".topbar-actions").appendChild(btn);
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

  $(".tb-left").prepend(group);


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
  const merge = document.createElement("option");
  merge.value = "merge";
  merge.dataset.replace = "1";
  merge.textContent = "Cập nhật thứ tự theo file (giữ các lot còn lại)";
  select.appendChild(merge);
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

// File là đoạn thứ tự từ lot thay đổi trở đi. Đoạn này được đặt tại vị trí sớm nhất
// mà các lot của nó đang đứng; lot trước đó và lot không có trong file giữ nguyên.
function mergeSequence(newLots){
  if(!canModifyQueue()){ toast("Chuyển về thời gian thực để sửa hàng đợi."); return false; }
  const started = l => state.consumedMap[l.id] > 0;
  const used = new Set();
  const block = [];
  const added = [], changed = [];
  for(const n of newLots){
    const old = state.lots.find(l => !used.has(l.id) && lotKey(l) === lotKey(n));
    if(!old){ block.push(n); added.push(n); continue; }
    used.add(old.id);
    if(started(old)) continue;
    if(old.originalQty !== n.originalQty){
      changed.push(`${old.code}: ${old.originalQty} → ${n.originalQty}`);
    }
    block.push({ ...old, originalQty:n.originalQty });
  }
  const first = state.lots.findIndex(l => used.has(l.id) && !started(l));
  if(first < 0){
    toast("Không lot nào trong file đang chờ trong hàng đợi nên không xác định được vị trí.");
    return false;
  }
  const head = state.lots.filter((l,i)=> started(l) || (i < first && !used.has(l.id)));
  const rest = state.lots.filter((l,i)=> !started(l) && i > first && !used.has(l.id));
  const result = head.concat(block, rest);
  const same = result.length === state.lots.length &&
    result.every((l,i)=> l.id === state.lots[i].id);
  if(same && !changed.length){
    toast("Thứ tự trong file giống hiện tại, không thay đổi gì.");
    return false;
  }
  const list = items => items.slice(0,10).join(", ") + (items.length>10 ? "…" : "");
  const prev = head[head.length-1];
  let message = (prev ? `Giữ nguyên đến lot ${prev.code}.\n\n` : "") +
    `Tiếp theo là ${block.length} lot theo file:\n` +
    list(block.map(l=>l.code)) +
    `\n\nSau đó là ${rest.length} lot còn lại, giữ thứ tự cũ` +
    (rest.length ? `, bắt đầu từ ${rest[0].code}.` : ".");
  if(added.length) message += `\n\nThêm mới: ${list(added.map(l=>`${l.code} ${l.model}`))}`;
  if(changed.length) message += `\n\nĐổi số lượng: ${list(changed)}`;
  if(!confirm(message)) return false;
  state.lots = result;
  return block.length;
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
  if(pos === "merge"){
    added = mergeSequence(newLots);
    if(!added) return;
  }else if(pos.startsWith("replace:")){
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
  toast(pos === "merge" ? `Đã cập nhật thứ tự ${added} lot.` : `Đã nhập ${added} lot vào hàng đợi.`);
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
          `Sản lượng theo file`;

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

/* TRA CỨU LOT — chỉ đọc dữ liệu của app.js, không sửa gì. */
(function(){
  const clean = v => String(v || "").replace(/\s+/g,"").toUpperCase().replace(/^0+(?=.)/,"");

  function when(tick){
    const t = computeEntryTimeForTick(tick, getAnchor(state.config), state.config);
    return t ? fmtDateTime(t) : "chưa có KHSX";
  }
  const range = (a,b) => a === b ? a : `${a} → ${b}`;

  function lotInfo(lot){
    const tick = state.currentTick;
    const { capTrim, capChassis } = state.config;
    const cap = capacity(state.config);
    const used = getActiveConsumedMap();
    const entered = getActiveEntryLog().slice(0, tick).filter(e => e.lotId === lot.id);

    let out = 0;
    const zones = { Trim:0, Chassis:0, Final:0 };
    entered.forEach(e => {
      const pos = tick - e.tick + 1;
      if(pos > cap) out++;
      else zones[pos <= capTrim ? "Trim" : pos <= capTrim + capChassis ? "Chassis" : "Final"]++;
    });

    // Xe chưa vào: đứng sau phần còn lại của các lot phía trước.
    const left = l => Math.max(0, l.originalQty - (used[l.id] || 0));
    const waiting = left(lot);
    let ahead = 0;
    for(const l of state.lots){
      if(l.id === lot.id) break;
      ahead += left(l);
    }
    const next = tick + ahead + 1;
    const last = next + waiting - 1;

    const rows = [];
    const onLine = Object.entries(zones).filter(z => z[1]).map(z => `${z[0]} ${z[1]}`).join(" · ");

    const first = entered[0], latest = entered[entered.length-1];
    if(first){
      rows.push([waiting ? "Bắt đầu vào" : "Vào chuyền",
        waiting ? fmtDateTime(first.entryTime) : range(fmtDateTime(first.entryTime), fmtDateTime(latest.entryTime))]);
    }
    if(waiting){
      rows.push([first ? "Xe còn lại vào" : "Dự kiến vào", range(when(next), when(last))]);
      if(!first && ahead) rows.push(["Đang chờ", `${ahead} xe phía trước`]);
    }
    const exitFirst = first ? (first.exitTime ? fmtDateTime(first.exitTime) : when(first.tick + cap)) : when(next + cap);
    const exitLast = waiting ? when(last + cap)
      : latest ? (latest.exitTime ? fmtDateTime(latest.exitTime) : when(latest.tick + cap)) : exitFirst;
    rows.push(["Ra Final", range(exitFirst, exitLast)]);
    // Trạng thái chung của lot và 3 ô số xe để tô nổi.
    const on = entered.length - out;
    const [status, label] =
      !entered.length ? ["wait","Chưa vào chuyền"] :
      waiting ? ["run","Đang vào chuyền"] :
      on ? ["run","Đang trên chuyền"] : ["done","Đã ra hết"];
    const chips = [["wait","Chưa vào",waiting,""], ["run","Trên chuyền",on,onLine], ["done","Đã ra",out,""]]
      .map(([k,t,n,note]) =>
        `<span class="chip chip--${k}${n ? " is-on" : ""}">${t} <b>${n}</b>${note ? ` <small>${note}</small>` : ""}</span>`
      ).join("");
    return { rows, status, label, chips };
  }

  function search(){
    const q = clean($("#lookupInput").value);
    const box = $("#lookupResult");
    if(!q){ box.innerHTML = `<p class="hint">Nhập mã lot, ví dụ 1219.</p>`; return; }

    // Mã trùng khít lên trước, sau đó đến mã có chứa chuỗi vừa gõ.
    let found = state.lots.filter(l => clean(l.code) === q);
    if(!found.length) found = state.lots.filter(l => clean(l.code).includes(q));
    if(!found.length){ box.innerHTML = `<p class="hint">Không tìm thấy lot này.</p>`; return; }

    const mode = state.timeMode === "simulation" ? "thời gian mô phỏng" : "thời gian thực";
    box.innerHTML =
      `<p class="hint">Tính theo ${mode}: ${fmtDateTime(state.simTime)}. Giờ tương lai là dự kiến.</p>` +
      found.slice(0,8).map(lot => {
        const info = lotInfo(lot);
        return `<div class="lookup-card lookup-card--${info.status}">
        <span class="lookup-badge chip--${info.status} is-on">${info.label}</span>
        <b>${escapeHtml(lot.code)}</b> — ${escapeHtml(lot.model)} · ${escapeHtml(lot.spec)} · ${escapeHtml(lot.originalQty)} xe
        <div class="lookup-chips">${info.chips}</div>
        <dl>${info.rows.map(([k,v]) => `<dt>${k}</dt><dd>${escapeHtml(v)}</dd>`).join("")}</dl>
      </div>`;
      }).join("") +
      (found.length > 8 ? `<p class="hint">Còn ${found.length-8} lot khác, hãy gõ mã đầy đủ hơn.</p>` : "");
  }

  $("#btnLookup").addEventListener("click", () => {
    openModal("lookupModal");
    search();
    $("#lookupInput").focus();
  });
  $("#lookupInput").addEventListener("input", search);
})();

/* MENU QUẢN TRỊ VIÊN */
(function(){
  const menu = $(".admin-menu"), toggle = $("#adminToggle");
  const set = open => {
    menu.classList.toggle("open", open);
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", () => set(!menu.classList.contains("open")));
  // Chọn một nút hoặc bấm ra ngoài thì đóng menu.
  document.addEventListener("click", e => {
    if(!menu.contains(e.target) || e.target.closest(".topbar-actions button")) set(false);
  });
  document.addEventListener("keydown", e => { if(e.key === "Escape") set(false); });
})();

document.addEventListener("DOMContentLoaded", init);
})();
