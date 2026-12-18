import { SFX_CATALOG, playSfxPreview, type SfxId } from "../engine/sfxSynth";
import type { StudioEffectType, StudioMediaClip } from "../engine/studioTypes";
import { StudioTimelineStore } from "../engine/studioTimelineStore";
import { COLOR_PRESETS } from "../gpu/colorShader";
import type { ColorFilterId, TransitionStyle } from "../engine/types";

export type AssetTabId = "media" | "captions" | "effects" | "transitions" | "colors" | "sfx";

export interface StudioEditorCallbacks {
  onSeek: (tSec: number) => void;
  onTogglePlay: () => void;
  onRescanBeats: () => void;
  onOpenSaveTemplate: () => void;
  onOpenAiLyrics: () => void;
  onAddMorePhotos: () => void;
  onExportNow: () => void;
}

const PLAIN_COLOR_NAMES: Record<ColorFilterId, string> = {
  ig_plum_rose_matte: "Hồng mận mờ",
  film_vintage_sharp: "Phim cổ điển",
  film_cool: "Phim lạnh",
  ig_mist_pink: "Hồng sương dịu",
  ig_dark_ff: "Tông đêm nổi",
  ig_vintage_film: "Phim hoài niệm",
  none: "Màu gốc",
  custom_cube: "Màu riêng",
};

const EFFECT_TOOLS: { type: StudioEffectType; name: string; desc: string }[] = [
  { type: "beat_flash", name: "Nháy theo nhịp", desc: "Chớp tối nhẹ đúng nhịp trống" },
  { type: "film_burn", name: "Cháy phim cam", desc: "Vệt nắng cam ấm lướt qua khung" },
  { type: "film_dust", name: "Hạt bụi lấp lánh", desc: "Đốm sáng phim nhỏ bay nhẹ" },
  { type: "bw_tint", name: "Đen trắng", desc: "Chuyển sang đen trắng dịu" },
  { type: "glitch_wave", name: "Nhiễu sóng", desc: "Sóng điện rung nhẹ đoạn chuyển" },
  { type: "grid_9", name: "Chia 9 ô", desc: "Chia lưới 9 ô đúng cao trào" },
];

const TRANSITION_TOOLS: { id: TransitionStyle; name: string; desc: string }[] = [
  { id: "double_flash", name: "Nháy đúp lóe sáng", desc: "Hai nhịp chớp mượt chuẩn cao trào" },
  { id: "soft_blur", name: "Tan sáng mờ dịu", desc: "Mờ mềm chuyển sang ảnh tiếp theo" },
  { id: "none", name: "Cắt thẳng", desc: "Chuyển trực tiếp không hiệu ứng" },
];

function fmtTime(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function getKeyframeForTime(clip: StudioMediaClip, tSec: number) {
  return clip.keyframes.find((k) => Math.abs(k.timeSec - tSec) <= 0.09) ?? null;
}

export class StudioEditorUI {
  private store: StudioTimelineStore;
  private cb: StudioEditorCallbacks;
  private activeAssetTab: AssetTabId = "media";
  private audioCtx: AudioContext | null = null;
  private dragState: {
    kind: "move" | "trim-l" | "trim-r" | "drop";
    track: "media" | "effect" | "caption" | "sfx";
    id: string;
    startClientX: number;
    origStart: number;
    origEnd: number;
    pxPerSec: number;
  } | null = null;

  constructor(store: StudioTimelineStore, cb: StudioEditorCallbacks) {
    this.store = store;
    this.cb = cb;
    this.wireStaticEvents();
    this.store.subscribe(() => {
      this.renderToolbarState();
      this.renderAssetsDrawer();
      this.renderInspector();
      this.renderTimelineTracks();
    });
  }

  private getAudioCtx(): AudioContext | null {
    if (this.audioCtx) return this.audioCtx;
    try {
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (Ctx) this.audioCtx = new Ctx();
    } catch {
      this.audioCtx = null;
    }
    return this.audioCtx;
  }

  private wireStaticEvents(): void {
    document.querySelectorAll<HTMLButtonElement>("#editor-asset-rail .rail-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.activeAssetTab = (btn.dataset.assetTab as AssetTabId) || "media";
        document
          .querySelectorAll<HTMLButtonElement>("#editor-asset-rail .rail-btn")
          .forEach((b) => b.classList.toggle("active", b === btn));
        this.renderAssetsDrawer();
      });
    });

    document.getElementById("tl-btn-play")?.addEventListener("click", () => this.cb.onTogglePlay());
    document.getElementById("tl-btn-undo")?.addEventListener("click", () => this.store.undo());
    document.getElementById("tl-btn-redo")?.addEventListener("click", () => this.store.redo());
    document.getElementById("tl-btn-split")?.addEventListener("click", () => {
      const sel = this.store.getSelection();
      const clipId = sel?.track === "media" ? sel.id : undefined;
      this.store.splitClipAt(this.store.getPlayheadSec(), clipId);
    });
    document.getElementById("tl-btn-delete")?.addEventListener("click", () => this.store.deleteSelected());
    document.getElementById("tl-btn-snap")?.addEventListener("click", () => this.store.toggleSnap());
    document.getElementById("tl-btn-rescan")?.addEventListener("click", () => this.cb.onRescanBeats());
    document.getElementById("tl-btn-save-template")?.addEventListener("click", () => this.cb.onOpenSaveTemplate());

    const zoomSlider = document.getElementById("tl-zoom-slider") as HTMLInputElement | null;
    zoomSlider?.addEventListener("input", () => {
      this.store.setZoomPxPerSec(Number(zoomSlider.value || 56));
    });

    window.addEventListener("pointermove", (e) => {
      if (!this.dragState) return;
      const d = this.dragState;
      const dt = (e.clientX - d.startClientX) / Math.max(12, d.pxPerSec);
      if (d.kind === "drop") {
        this.store.setDropTime(d.origStart + dt);
      } else if (d.kind === "move") {
        const len = Math.max(0.2, d.origEnd - d.origStart);
        const s = Math.max(0, d.origStart + dt);
        this.store.moveOrTrimBlock(d.track, d.id, s, s + len, false);
      } else if (d.kind === "trim-l") {
        const s = Math.min(d.origEnd - 0.25, Math.max(0, d.origStart + dt));
        this.store.moveOrTrimBlock(d.track, d.id, s, d.origEnd, false);
      } else if (d.kind === "trim-r") {
        const eT = Math.max(d.origStart + 0.25, d.origEnd + dt);
        this.store.moveOrTrimBlock(d.track, d.id, d.origStart, eT, false);
      }
    });

    window.addEventListener("pointerup", () => {
      this.dragState = null;
    });
  }

  public renderAll(): void {
    this.renderToolbarState();
    this.renderAssetsDrawer();
    this.renderInspector();
    this.renderTimelineTracks();
  }

  private renderToolbarState(): void {
    const project = this.store.getProject();
    const t = this.store.getPlayheadSec();
    const undoBtn = document.getElementById("tl-btn-undo") as HTMLButtonElement | null;
    const redoBtn = document.getElementById("tl-btn-redo") as HTMLButtonElement | null;
    const snapBtn = document.getElementById("tl-btn-snap") as HTMLButtonElement | null;
    const tcEl = document.getElementById("tl-timecode");
    const zoomSlider = document.getElementById("tl-zoom-slider") as HTMLInputElement | null;

    if (undoBtn) undoBtn.disabled = !this.store.canUndo();
    if (redoBtn) redoBtn.disabled = !this.store.canRedo();
    if (snapBtn) snapBtn.classList.toggle("active", project.snapEnabled);
    if (tcEl) tcEl.textContent = `${fmtTime(t)} / ${fmtTime(project.durationSec)}`;
    if (zoomSlider) zoomSlider.value = String(this.store.getZoomPxPerSec());
  }

  private renderAssetsDrawer(): void {
    const box = document.getElementById("editor-asset-content");
    if (!box) return;
    box.innerHTML = "";
    const project = this.store.getProject();
    const playhead = this.store.getPlayheadSec();

    if (this.activeAssetTab === "media") {
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "btn btn-primary btn-xs btn-full";
      addBtn.textContent = "+ Thêm ảnh";
      addBtn.addEventListener("click", () => this.cb.onAddMorePhotos());
      box.appendChild(addBtn);

      project.mediaClips.forEach((clip, idx) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "asset-item-btn";
        b.innerHTML = `<span>${idx + 1}. ${clip.label}</span><span class="asset-item-sub">${clip.startSec.toFixed(1)}s – ${clip.endSec.toFixed(1)}s</span>`;
        b.addEventListener("click", () => {
          this.store.setSelection({ track: "media", id: clip.id });
          this.cb.onSeek(clip.startSec + 0.05);
        });
        box.appendChild(b);
      });
      return;
    }

    if (this.activeAssetTab === "captions") {
      const addCap = document.createElement("button");
      addCap.type = "button";
      addCap.className = "btn btn-primary btn-xs btn-full";
      addCap.textContent = "+ Thêm dòng chữ";
      addCap.addEventListener("click", () => {
        this.store.addCaptionBlock(playhead, "Dòng chữ mới", "~ cảm xúc ~");
      });
      box.appendChild(addCap);

      const aiBtn = document.createElement("button");
      aiBtn.type = "button";
      aiBtn.className = "btn btn-secondary btn-xs btn-full";
      aiBtn.textContent = "Tự nghe nhạc viết chữ";
      aiBtn.addEventListener("click", () => this.cb.onOpenAiLyrics());
      box.appendChild(aiBtn);

      project.captionBlocks.forEach((cap) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "asset-item-btn";
        b.innerHTML = `<span>${cap.line1 || "(Chưa gõ)"}</span><span class="asset-item-sub">${cap.startSec.toFixed(1)}s – ${cap.endSec.toFixed(1)}s</span>`;
        b.addEventListener("click", () => {
          this.store.setSelection({ track: "caption", id: cap.id });
          this.cb.onSeek(cap.startSec + 0.02);
        });
        box.appendChild(b);
      });
      return;
    }

    if (this.activeAssetTab === "effects") {
      EFFECT_TOOLS.forEach((fx) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "asset-item-btn";
        b.innerHTML = `<span>+ ${fx.name}</span><span class="asset-item-sub">${fx.desc}</span>`;
        b.addEventListener("click", () => this.store.addEffectBlock(fx.type, playhead));
        box.appendChild(b);
      });
      return;
    }

    if (this.activeAssetTab === "transitions") {
      TRANSITION_TOOLS.forEach((tr) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "asset-item-btn";
        b.innerHTML = `<span>${tr.name}</span><span class="asset-item-sub">${tr.desc}</span>`;
        b.addEventListener("click", () => {
          const sel = this.store.getSelection();
          const clip =
            sel?.track === "media"
              ? project.mediaClips.find((c) => c.id === sel.id)
              : project.mediaClips[1] ?? project.mediaClips[0];
          if (clip) {
            this.store.updateClip(clip.id, { transitionIn: tr.id });
          }
          const updated = this.store.getProject();
          updated.transitionStyle = tr.id;
          this.store.setProject(updated);
        });
        box.appendChild(b);
      });
      return;
    }

    if (this.activeAssetTab === "colors") {
      COLOR_PRESETS.filter((p) => p.id !== "custom_cube").forEach((preset) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "asset-item-btn";
        const vnName = PLAIN_COLOR_NAMES[preset.id] || preset.label;
        b.innerHTML = `<span>${vnName}</span><span class="asset-item-sub">Áp vào đoạn ảnh đang chọn</span>`;
        b.addEventListener("click", () => {
          const sel = this.store.getSelection();
          const clip =
            sel?.track === "media"
              ? project.mediaClips.find((c) => c.id === sel.id)
              : project.mediaClips[0];
          if (clip) {
            this.store.updateClip(clip.id, {
              colorFilter: preset.id,
              colorIntensity: preset.id === "none" ? 0 : preset.defaultIntensity / 100,
            });
          }
        });
        box.appendChild(b);
      });
      return;
    }

    // sfx
    SFX_CATALOG.forEach((sfx) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "asset-item-btn";
      b.innerHTML = `<span>+ ${sfx.name}</span><span class="asset-item-sub">${sfx.description}</span>`;
      b.addEventListener("click", () => {
        this.store.addSfxBlock(sfx.id, playhead);
        const ctx = this.getAudioCtx();
        if (ctx) playSfxPreview(ctx, sfx.id, 0.7);
      });
      box.appendChild(b);
    });
  }

  private renderInspector(): void {
    const body = document.getElementById("inspector-body");
    const badge = document.getElementById("inspector-target-badge");
    if (!body || !badge) return;
    body.innerHTML = "";

    const project = this.store.getProject();
    const sel = this.store.getSelection();
    const playhead = this.store.getPlayheadSec();

    if (!sel || sel.track === "audio") {
      badge.textContent = "Nhạc nền";
      body.innerHTML = `<div class="dz-sub">Bấm vào chấm vàng trên hàng Âm thanh để thêm hoặc bớt Nhịp trống, hoặc kéo cờ cam Cao trào.</div>`;
      return;
    }

    if (sel.track === "media") {
      const clip = project.mediaClips.find((c) => c.id === sel.id) ?? project.mediaClips[0];
      if (!clip) return;
      badge.textContent = clip.label;
      const nearKf = getKeyframeForTime(clip, playhead);

      const easingRow = document.createElement("div");
      easingRow.className = "seg-btn-group";
      const btnSmooth = document.createElement("button");
      btnSmooth.type = "button";
      btnSmooth.className = `btn btn-xs${(!nearKf || nearKf.easing === "smooth") ? " active" : ""}`;
      btnSmooth.textContent = "Lướt mượt";
      btnSmooth.addEventListener("click", () => this.store.setKeyframeEasing(clip.id, playhead, "smooth"));

      const btnLinear = document.createElement("button");
      btnLinear.type = "button";
      btnLinear.className = `btn btn-xs${nearKf?.easing === "linear" ? " active" : ""}`;
      btnLinear.textContent = "Lướt đều";
      btnLinear.addEventListener("click", () => this.store.setKeyframeEasing(clip.id, playhead, "linear"));
      easingRow.append(btnSmooth, btnLinear);
      body.appendChild(easingRow);

      const addSliderWithDiamond = (
        label: string,
        min: number,
        max: number,
        step: number,
        value: number,
        unit: string,
        onInput: (v: number) => void,
        makeKfValues: (v: number) => Partial<{ zoom: number; panX: number; panY: number; rotationDeg: number; opacity: number }>
      ) => {
        const wrap = document.createElement("div");
        wrap.className = "kf-row";
        const row = document.createElement("div");
        row.className = "slider-row";
        const lbl = document.createElement("span");
        lbl.textContent = label;
        const inp = document.createElement("input");
        inp.type = "range";
        inp.min = String(min);
        inp.max = String(max);
        inp.step = String(step);
        inp.value = String(value);
        const valSpan = document.createElement("span");
        valSpan.textContent = `${value}${unit}`;
        inp.addEventListener("input", () => {
          const num = Number(inp.value);
          valSpan.textContent = `${num}${unit}`;
          onInput(num);
        });
        row.append(lbl, inp, valSpan);

        const dia = document.createElement("button");
        dia.type = "button";
        dia.className = `kf-diamond-btn${nearKf ? " active" : ""}`;
        dia.textContent = "◆";
        dia.title = "Thêm/xóa điểm chuyển động";
        dia.addEventListener("click", () => {
          this.store.toggleMotionKeyframe(clip.id, playhead, makeKfValues(Number(inp.value)));
        });
        wrap.append(row, dia);
        body.appendChild(wrap);
      };

      addSliderWithDiamond(
        "Phóng to",
        100,
        160,
        1,
        Math.round((nearKf?.zoom ?? 1.08) * 100),
        "%",
        (v) => this.store.toggleMotionKeyframe(clip.id, playhead, { zoom: v / 100 }),
        (v) => ({ zoom: v / 100 })
      );
      addSliderWithDiamond(
        "Dịch ngang",
        -30,
        30,
        1,
        Math.round((nearKf?.panX ?? 0) * 100),
        "%",
        (v) => this.store.toggleMotionKeyframe(clip.id, playhead, { panX: v / 100 }),
        (v) => ({ panX: v / 100 })
      );
      addSliderWithDiamond(
        "Dịch dọc",
        -30,
        30,
        1,
        Math.round((nearKf?.panY ?? 0) * 100),
        "%",
        (v) => this.store.toggleMotionKeyframe(clip.id, playhead, { panY: v / 100 }),
        (v) => ({ panY: v / 100 })
      );
      addSliderWithDiamond(
        "Xoay góc",
        -12,
        12,
        0.5,
        nearKf?.rotationDeg ?? 0,
        "°",
        (v) => this.store.toggleMotionKeyframe(clip.id, playhead, { rotationDeg: v }),
        (v) => ({ rotationDeg: v })
      );
      addSliderWithDiamond(
        "Độ mờ",
        10,
        100,
        1,
        Math.round(clip.opacity * 100),
        "%",
        (v) => this.store.updateClip(clip.id, { opacity: v / 100 }, false),
        (v) => ({ opacity: v / 100 })
      );

      // Tông màu selector
      const colorLbl = document.createElement("label");
      colorLbl.className = "field-label";
      colorLbl.textContent = "Tông màu";
      const colorSel = document.createElement("select");
      colorSel.className = "input-select";
      COLOR_PRESETS.filter((p) => p.id !== "custom_cube").forEach((p) => {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = PLAIN_COLOR_NAMES[p.id] || p.label;
        opt.selected = p.id === clip.colorFilter;
        colorSel.appendChild(opt);
      });
      colorSel.addEventListener("change", () => {
        const chosen = colorSel.value as ColorFilterId;
        this.store.updateClip(clip.id, {
          colorFilter: chosen,
          colorIntensity: chosen === "none" ? 0 : Math.max(0.5, clip.colorIntensity || 0.78),
        });
      });
      body.append(colorLbl, colorSel);
      return;
    }

    if (sel.track === "effect") {
      const fx = project.effectBlocks.find((b) => b.id === sel.id);
      if (!fx) return;
      badge.textContent = fx.label;

      const makeSlider = (name: string, val: number, max: number, onChange: (n: number) => void) => {
        const row = document.createElement("div");
        row.className = "slider-row";
        row.innerHTML = `<span>${name}</span>`;
        const inp = document.createElement("input");
        inp.type = "range";
        inp.min = "0";
        inp.max = String(max);
        inp.step = "1";
        inp.value = String(Math.round(val));
        const out = document.createElement("span");
        out.textContent = `${Math.round(val)}%`;
        inp.addEventListener("input", () => {
          out.textContent = `${inp.value}%`;
          onChange(Number(inp.value));
        });
        row.append(inp, out);
        body.appendChild(row);
      };

      makeSlider("Độ mạnh", fx.strength * 100, 100, (n) => {
        this.store.updateEffectBlock(fx.id, { strength: n / 100 }, false);
      });
      makeSlider("Độ nháy theo nhịp", fx.beatFlashAmount * 100, 150, (n) => {
        this.store.updateEffectBlock(fx.id, { beatFlashAmount: n / 100 }, false);
      });
      return;
    }

    if (sel.track === "caption") {
      const cap = project.captionBlocks.find((c) => c.id === sel.id);
      if (!cap) return;
      badge.textContent = "Chữ chạy";

      const l1 = document.createElement("input");
      l1.type = "text";
      l1.className = "input-select";
      l1.value = cap.line1;
      l1.placeholder = "Dòng 1";
      l1.addEventListener("input", () => this.store.updateCaptionBlock(cap.id, { line1: l1.value }, false));

      const l2 = document.createElement("input");
      l2.type = "text";
      l2.className = "input-select";
      l2.value = cap.line2;
      l2.placeholder = "Dòng 2";
      l2.addEventListener("input", () => this.store.updateCaptionBlock(cap.id, { line2: l2.value }, false));

      const sizeRow = document.createElement("div");
      sizeRow.className = "slider-row";
      sizeRow.innerHTML = `<span>Cỡ chữ</span>`;
      const sizeInp = document.createElement("input");
      sizeInp.type = "range";
      sizeInp.min = "70";
      sizeInp.max = "145";
      sizeInp.value = String(Math.round(cap.fontSizeScale * 100));
      const sizeOut = document.createElement("span");
      sizeOut.textContent = `${Math.round(cap.fontSizeScale * 100)}%`;
      sizeInp.addEventListener("input", () => {
        sizeOut.textContent = `${sizeInp.value}%`;
        this.store.updateCaptionBlock(cap.id, { fontSizeScale: Number(sizeInp.value) / 100 }, false);
      });
      sizeRow.append(sizeInp, sizeOut);

      const posRow = document.createElement("div");
      posRow.className = "slider-row";
      posRow.innerHTML = `<span>Vị trí cao/thấp</span>`;
      const posInp = document.createElement("input");
      posInp.type = "range";
      posInp.min = "20";
      posInp.max = "88";
      posInp.value = String(Math.round(cap.yPercent));
      const posOut = document.createElement("span");
      posOut.textContent = `${Math.round(cap.yPercent)}%`;
      posInp.addEventListener("input", () => {
        posOut.textContent = `${posInp.value}%`;
        this.store.updateCaptionBlock(cap.id, { yPercent: Number(posInp.value) }, false);
      });
      posRow.append(posInp, posOut);

      const aiBtn = document.createElement("button");
      aiBtn.type = "button";
      aiBtn.className = "btn btn-primary btn-xs btn-full";
      aiBtn.textContent = "Tự nghe nhạc viết chữ";
      aiBtn.addEventListener("click", () => this.cb.onOpenAiLyrics());

      body.append(l1, l2, sizeRow, posRow, aiBtn);
      return;
    }

    if (sel.track === "sfx") {
      const sfx = project.sfxBlocks.find((s) => s.id === sel.id);
      if (!sfx) return;
      badge.textContent = sfx.label;

      const selEl = document.createElement("select");
      selEl.className = "input-select";
      SFX_CATALOG.forEach((item) => {
        const opt = document.createElement("option");
        opt.value = item.id;
        opt.textContent = item.name;
        opt.selected = item.id === sfx.sfxId;
        selEl.appendChild(opt);
      });
      selEl.addEventListener("change", () => {
        this.store.updateSfxBlock(sfx.id, { sfxId: selEl.value as SfxId });
      });

      const volRow = document.createElement("div");
      volRow.className = "slider-row";
      volRow.innerHTML = `<span>Âm lượng</span>`;
      const volInp = document.createElement("input");
      volInp.type = "range";
      volInp.min = "10";
      volInp.max = "120";
      volInp.value = String(Math.round(sfx.volume * 100));
      const volOut = document.createElement("span");
      volOut.textContent = `${Math.round(sfx.volume * 100)}%`;
      volInp.addEventListener("input", () => {
        volOut.textContent = `${volInp.value}%`;
        this.store.updateSfxBlock(sfx.id, { volume: Number(volInp.value) / 100 }, false);
      });
      volRow.append(volInp, volOut);

      const previewBtn = document.createElement("button");
      previewBtn.type = "button";
      previewBtn.className = "btn btn-secondary btn-xs btn-full";
      previewBtn.textContent = "Nghe thử tiếng động";
      previewBtn.addEventListener("click", () => {
        const ctx = this.getAudioCtx();
        if (ctx) playSfxPreview(ctx, sfx.sfxId, sfx.volume);
      });

      body.append(selEl, volRow, previewBtn);
    }
  }

  private renderTimelineTracks(): void {
    const wrap = document.getElementById("tl-tracks-canvas-wrap");
    if (!wrap) return;
    wrap.innerHTML = "";

    const project = this.store.getProject();
    const pxPerSec = this.store.getZoomPxPerSec();
    const totalW = Math.max(640, Math.round(project.durationSec * pxPerSec));
    wrap.style.width = `${totalW + 112}px`;

    // Ruler
    const ruler = document.createElement("div");
    ruler.className = "tl-ruler";
    ruler.style.width = `${totalW}px`;
    for (let s = 0; s <= Math.ceil(project.durationSec); s++) {
      const tick = document.createElement("span");
      tick.style.position = "absolute";
      tick.style.left = `${s * pxPerSec}px`;
      tick.style.top = "2px";
      tick.style.fontSize = "10px";
      tick.style.color = "#9398AA";
      tick.textContent = `${s}s`;
      ruler.appendChild(tick);
    }
    ruler.addEventListener("click", (e) => {
      const rect = ruler.getBoundingClientRect();
      const t = Math.max(0, Math.min(project.durationSec, (e.clientX - rect.left) / pxPerSec));
      this.cb.onSeek(t);
    });
    wrap.appendChild(ruler);

    const makeBlockEl = (
      track: "media" | "effect" | "caption" | "sfx",
      id: string,
      label: string,
      startSec: number,
      endSec: number,
      extraClass: string,
      keyframeTimes: number[] = []
    ) => {
      const sel = this.store.getSelection();
      const isSel = sel && "id" in sel && sel.track === track && sel.id === id;
      const el = document.createElement("div");
      el.className = `tl-block ${extraClass}${isSel ? " selected" : ""}`;
      el.style.left = `${startSec * pxPerSec}px`;
      el.style.width = `${Math.max(24, (endSec - startSec) * pxPerSec)}px`;

      const txt = document.createElement("span");
      txt.textContent = label;
      txt.style.overflow = "hidden";
      txt.style.textOverflow = "ellipsis";
      txt.style.whiteSpace = "nowrap";
      el.appendChild(txt);

      keyframeTimes.forEach((kt) => {
        const rel = Math.max(0, kt - startSec);
        const dia = document.createElement("span");
        dia.className = "tl-kf-diamond";
        dia.style.left = `${rel * pxPerSec}px`;
        el.appendChild(dia);
      });

      const hl = document.createElement("span");
      hl.className = "tl-handle left";
      const hr = document.createElement("span");
      hr.className = "tl-handle right";
      el.append(hl, hr);

      hl.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        this.store.setSelection({ track, id });
        this.dragState = {
          kind: "trim-l",
          track,
          id,
          startClientX: e.clientX,
          origStart: startSec,
          origEnd: endSec,
          pxPerSec,
        };
      });
      hr.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        this.store.setSelection({ track, id });
        this.dragState = {
          kind: "trim-r",
          track,
          id,
          startClientX: e.clientX,
          origStart: startSec,
          origEnd: endSec,
          pxPerSec,
        };
      });
      el.addEventListener("pointerdown", (e) => {
        e.stopPropagation();
        this.store.setSelection({ track, id });
        this.dragState = {
          kind: "move",
          track,
          id,
          startClientX: e.clientX,
          origStart: startSec,
          origEnd: endSec,
          pxPerSec,
        };
      });
      return el;
    };

    const makeRow = (label: string, extraClass = "") => {
      const row = document.createElement("div");
      row.className = `tl-row ${extraClass}`;
      row.style.width = `${totalW}px`;
      const lbl = document.createElement("span");
      lbl.className = "tl-row-label";
      lbl.textContent = label;
      row.appendChild(lbl);
      return row;
    };

    // Row 1: Ảnh / Video
    const mediaRow = makeRow("Ảnh / Video");
    project.mediaClips.forEach((c) => {
      mediaRow.appendChild(
        makeBlockEl(
          "media",
          c.id,
          c.label,
          c.startSec,
          c.endSec,
          "",
          c.keyframes.map((k) => k.timeSec)
        )
      );
    });
    wrap.appendChild(mediaRow);

    // Row 2: Hiệu ứng
    const fxRow = makeRow("Hiệu ứng");
    project.effectBlocks.forEach((fx) => {
      fxRow.appendChild(
        makeBlockEl("effect", fx.id, fx.label, fx.startSec, fx.endSec, "tl-block-effect")
      );
    });
    wrap.appendChild(fxRow);

    // Row 3: Chữ chạy
    const capRow = makeRow("Chữ chạy");
    project.captionBlocks.forEach((c) => {
      capRow.appendChild(
        makeBlockEl("caption", c.id, c.line1 || "Chữ chạy", c.startSec, c.endSec, "tl-block-caption")
      );
    });
    wrap.appendChild(capRow);

    // Row 4: Âm thanh (waveform + yellow Nhịp trống + orange Cao trào + SFX blocks)
    const audioRow = makeRow("Âm thanh", "tl-row-audio");
    const wave = document.createElement("canvas");
    wave.className = "tl-waveform-canvas";
    wave.width = totalW;
    wave.height = 48;
    const wCtx = wave.getContext("2d");
    if (wCtx) {
      const peaks = project.audioTrack.waveformPeaks;
      wCtx.fillStyle = "rgba(0, 212, 255, 0.28)";
      const bars = peaks.length > 0 ? peaks.length : 80;
      const bw = totalW / bars;
      for (let i = 0; i < bars; i++) {
        const amp = peaks.length > 0 ? peaks[i] : 0.25 + 0.35 * Math.abs(Math.sin(i * 0.4));
        const bh = Math.max(3, amp * 36);
        wCtx.fillRect(i * bw + 1, (48 - bh) / 2, Math.max(1.5, bw - 2), bh);
      }
    }
    audioRow.appendChild(wave);

    audioRow.addEventListener("click", (e) => {
      const rect = audioRow.getBoundingClientRect();
      const t = (e.clientX - rect.left) / pxPerSec;
      this.store.toggleKickAt(t);
    });

    project.audioTrack.kickTimes.forEach((kt) => {
      const dot = document.createElement("button");
      dot.type = "button";
      dot.className = "tl-kick-dot";
      dot.style.left = `${kt * pxPerSec}px`;
      dot.title = `Nhịp trống (${kt.toFixed(2)}s)`;
      dot.addEventListener("click", (e) => {
        e.stopPropagation();
        this.store.toggleKickAt(kt);
      });
      audioRow.appendChild(dot);
    });

    const flag = document.createElement("div");
    flag.className = "tl-drop-flag";
    flag.style.left = `${project.audioTrack.dropTime * pxPerSec}px`;
    const tag = document.createElement("span");
    tag.className = "tl-drop-flag-tag";
    tag.textContent = "Cao trào";
    flag.appendChild(tag);
    flag.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      this.dragState = {
        kind: "drop",
        track: "media",
        id: "drop",
        startClientX: e.clientX,
        origStart: project.audioTrack.dropTime,
        origEnd: project.audioTrack.dropTime,
        pxPerSec,
      };
    });
    audioRow.appendChild(flag);

    project.sfxBlocks.forEach((sfx) => {
      const el = makeBlockEl(
        "sfx",
        sfx.id,
        sfx.label,
        sfx.startSec,
        sfx.startSec + sfx.durationSec,
        "tl-block-sfx"
      );
      el.style.top = "20px";
      el.style.bottom = "2px";
      audioRow.appendChild(el);
    });

    wrap.appendChild(audioRow);

    // Playhead vertical line
    const ph = document.createElement("div");
    ph.className = "tl-playhead";
    ph.style.left = `${98 + this.store.getPlayheadSec() * pxPerSec}px`;
    wrap.appendChild(ph);
  }
}
