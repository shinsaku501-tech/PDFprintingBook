(() => {
  'use strict';

  // pdf.js Worker設定
  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
  }

  const MM_TO_PT = 72 / 25.4;

  // 用紙サイズ定義 (横向き pt)
  const PAPER_SIZES_MM = {
    a4: { label: 'A4横', w: 297, h: 210 },
    a3: { label: 'A3横', w: 420, h: 297 },
    b4: { label: 'B4横', w: 364, h: 257 },
    b5: { label: 'B5横', w: 257, h: 182 },
  };

  // おまかせプリセット
  const PRESETS = {
    standard: { centerMargin: 6, outerMargin: 5, scalePercent: 100, bleedOffset: 0 },
    wide: { centerMargin: 12, outerMargin: 10, scalePercent: 100, bleedOffset: 0 },
    fit: { centerMargin: 0, outerMargin: 0, scalePercent: 100, bleedOffset: 0 },
  };

  // アプリケーション状態
  const state = {
    fileName: '',
    pdfBytes: null,
    pdfLibDoc: null,
    pdfJsDoc: null,
    pageCount: 0,
    basePageSizePt: { w: 419.53, h: 595.28 }, // A5縦相当を初期値
    pageCanvases: [], // 1-indexed cache of rendered HTMLCanvasElement
    currentSheetIdx: 0, // 0 .. (totalSides - 1)
    sheets: [], // [{ sheetNum, side: 'front'|'back', leftPage, rightPage }]
  };

  // DOM要素
  const el = {
    dropZone: document.getElementById('dropZone'),
    fileInput: document.getElementById('fileInput'),
    fileInfo: document.getElementById('fileInfo'),
    fileName: document.getElementById('fileName'),
    fileMeta: document.getElementById('fileMeta'),
    changeFileBtn: document.getElementById('changeFileBtn'),
    pageWarning: document.getElementById('pageWarning'),
    pageWarningText: document.getElementById('pageWarningText'),
    blankPosWrap: document.getElementById('blankPosWrap'),
    errorBox: document.getElementById('errorBox'),

    paperSize: document.getElementById('paperSize'),
    presetBtns: document.querySelectorAll('.preset-btn'),
    centerMargin: document.getElementById('centerMargin'),
    outerMargin: document.getElementById('outerMargin'),
    scalePercent: document.getElementById('scalePercent'),
    bleedOffset: document.getElementById('bleedOffset'),

    downloadBtn: document.getElementById('downloadBtn'),
    prevSheetBtn: document.getElementById('prevSheetBtn'),
    nextSheetBtn: document.getElementById('nextSheetBtn'),
    sheetSelect: document.getElementById('sheetSelect'),
    showGuides: document.getElementById('showGuides'),

    emptyState: document.getElementById('emptyState'),
    previewCanvasWrap: document.getElementById('previewCanvasWrap'),
    previewCanvas: document.getElementById('previewCanvas'),
    sheetSideBadge: document.getElementById('sheetSideBadge'),
    leftPageBadge: document.getElementById('leftPageBadge'),
    rightPageBadge: document.getElementById('rightPageBadge'),
    guideLegend: document.getElementById('guideLegend'),
  };

  // ユーティリティ
  function getBindingDir() {
    const checked = document.querySelector('input[name="bindingDir"]:checked');
    return checked ? checked.value : 'right';
  }

  function getBlankPosition() {
    const checked = document.querySelector('input[name="blankPos"]:checked');
    return checked ? checked.value : 'end';
  }

  function getSettings() {
    return {
      bindingDir: getBindingDir(),
      blankPos: getBlankPosition(),
      paperSize: el.paperSize.value,
      centerMarginMm: Math.max(0, parseFloat(el.centerMargin.value) || 0),
      outerMarginMm: Math.max(0, parseFloat(el.outerMargin.value) || 0),
      scalePercent: Math.max(10, Math.min(200, parseFloat(el.scalePercent.value) || 100)),
      bleedOffsetMm: parseFloat(el.bleedOffset.value) || 0,
      showGuides: el.showGuides.checked,
    };
  }

  function showError(msg) {
    el.errorBox.textContent = msg;
    el.errorBox.classList.remove('hidden');
  }

  function clearError() {
    el.errorBox.textContent = '';
    el.errorBox.classList.add('hidden');
  }

  // 論理ページ配列の生成（1..pageCount + 白紙null）
  function buildLogicalPages(pageCount, blankPos) {
    const remainder = pageCount % 4;
    const padCount = remainder === 0 ? 0 : 4 - remainder;
    const pages = [];
    for (let i = 1; i <= pageCount; i++) {
      pages.push(i);
    }
    if (padCount > 0) {
      const blanks = Array(padCount).fill(null);
      if (blankPos === 'beforeLast' && pageCount >= 2) {
        // 最終ページ（裏表紙）の手前に白紙を挿入
        const last = pages.pop();
        pages.push(...blanks, last);
      } else {
        // 末尾に追加
        pages.push(...blanks);
      }
    }
    return { pages, padCount };
  }

  // 中綴じ面付け順の計算
  function computeImpositionSheets(pageCount, bindingDir, blankPos) {
    if (pageCount <= 0) return [];
    const { pages } = buildLogicalPages(pageCount, blankPos);
    const total = pages.length; // 4の倍数
    const sheetCount = total / 4;
    const result = [];

    for (let s = 0; s < sheetCount; s++) {
      // 1-basedの論理スロットインデックス (0-based配列から取得)
      const pFrontFirst = pages[2 * s];           // 1, 3, ...
      const pFrontLast = pages[total - 1 - 2 * s]; // T, T-2, ...
      const pBackSecond = pages[2 * s + 1];      // 2, 4, ...
      const pBackPrev = pages[total - 2 - 2 * s]; // T-1, T-3, ...

      if (bindingDir === 'right') {
        // 右綴じ（縦書き・右開き）：表面 [1 - 8], 裏面 [7 - 2]
        result.push({
          sheetNumber: s + 1,
          side: 'front',
          leftPage: pFrontFirst,
          rightPage: pFrontLast,
        });
        result.push({
          sheetNumber: s + 1,
          side: 'back',
          leftPage: pBackPrev,
          rightPage: pBackSecond,
        });
      } else {
        // 左綴じ（横書き・左開き）：表面 [8 - 1], 裏面 [2 - 7]
        result.push({
          sheetNumber: s + 1,
          side: 'front',
          leftPage: pFrontLast,
          rightPage: pFrontFirst,
        });
        result.push({
          sheetNumber: s + 1,
          side: 'back',
          leftPage: pBackSecond,
          rightPage: pBackPrev,
        });
      }
    }
    return result;
  }

  // 出力用紙サイズ (pt) を取得
  function getOutputPaperSizePt(paperSizeKey) {
    if (paperSizeKey === 'auto') {
      return {
        w: state.basePageSizePt.w * 2,
        h: state.basePageSizePt.h,
      };
    }
    const spec = PAPER_SIZES_MM[paperSizeKey] || PAPER_SIZES_MM.a4;
    return {
      w: spec.w * MM_TO_PT,
      h: spec.h * MM_TO_PT,
    };
  }

  // 配置座標計算 (PDF座標系: 左下原点 pt, 及びCanvas座標系でも共用可能な幅・高さ・座標)
  function computeSlotPlacement(sheetW, sheetH, srcW, srcH, sideSlot, settings) {
    const outerPt = settings.outerMarginMm * MM_TO_PT;
    const centerPt = settings.centerMarginMm * MM_TO_PT;
    const bleedPt = settings.bleedOffsetMm * MM_TO_PT;
    const halfCenter = centerPt / 2;

    const slotW = Math.max(1, sheetW / 2 - outerPt - halfCenter);
    const slotH = Math.max(1, sheetH - 2 * outerPt);

    const fitScale = Math.min(slotW / srcW, slotH / srcH);
    const finalScale = fitScale * (settings.scalePercent / 100);

    const drawW = srcW * finalScale;
    const drawH = srcH * finalScale;

    // 縦方向はスロット中央に配置（PDF左下原点）
    const y = outerPt + (slotH - drawH) / 2;

    // 横方向は中央（ノド）基準で寄せ、bleedOffset分だけ内側へ寄せる
    let x;
    if (sideSlot === 'left') {
      x = sheetW / 2 - halfCenter - drawW + bleedPt;
    } else {
      x = sheetW / 2 + halfCenter - bleedPt;
    }

    return { x, y, drawW, drawH, outerPt, centerPt, halfCenter };
  }

  // PDF読み込み処理
  async function loadPdfFile(file) {
    clearError();
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      showError('PDFファイル（.pdf）を選択してください。');
      return;
    }

    try {
      const buffer = await file.arrayBuffer();
      const bytesForPdfLib = new Uint8Array(buffer.slice(0));
      const bytesForPdfJs = new Uint8Array(buffer.slice(0));

      const pdfLibDoc = await PDFLib.PDFDocument.load(bytesForPdfLib);
      const pdfJsDoc = await pdfjsLib.getDocument({ data: bytesForPdfJs }).promise;

      const pageCount = pdfLibDoc.getPageCount();
      if (pageCount === 0) {
        showError('ページが含まれていないPDFです。');
        return;
      }

      // 先頭ページの表示サイズ（回転考慮）を取得
      const firstPage = pdfLibDoc.getPage(0);
      const rawSize = firstPage.getSize();
      const angle = firstPage.getRotation().angle || 0;
      const baseW = angle === 90 || angle === 270 ? rawSize.height : rawSize.width;
      const baseH = angle === 90 || angle === 270 ? rawSize.width : rawSize.height;

      state.fileName = file.name;
      state.pdfBytes = bytesForPdfLib;
      state.pdfLibDoc = pdfLibDoc;
      state.pdfJsDoc = pdfJsDoc;
      state.pageCount = pageCount;
      state.basePageSizePt = { w: baseW, h: baseH };
      state.pageCanvases = new Array(pageCount + 1).fill(null);
      state.currentSheetIdx = 0;

      // UI更新
      el.dropZone.classList.add('hidden');
      el.fileInfo.classList.remove('hidden');
      el.fileName.textContent = file.name;

      const wMm = (baseW / MM_TO_PT).toFixed(0);
      const hMm = (baseH / MM_TO_PT).toFixed(0);
      const totalPadded = Math.ceil(pageCount / 4) * 4;
      const sheetTotal = totalPadded / 4;
      el.fileMeta.textContent = `全 ${pageCount} ページ（1ページあたり ${wMm} × ${hMm} mm）／ 印刷用紙 ${sheetTotal} 枚（${sheetTotal * 2} 面）`;

      // 4の倍数チェック
      const remainder = pageCount % 4;
      if (remainder !== 0) {
        const padCount = 4 - remainder;
        el.pageWarningText.textContent =
          `ページ数が4の倍数ではありません（現在 ${pageCount} ページ：足りない ${padCount} ページ分の白紙を自動挿入し、${totalPadded} ページとして面付けします）。`;
        el.pageWarning.classList.remove('hidden');
        if (pageCount >= 2) {
          el.blankPosWrap.classList.remove('hidden');
        } else {
          el.blankPosWrap.classList.add('hidden');
        }
      } else {
        el.pageWarning.classList.add('hidden');
      }

      // 全ページをバックグラウンド/オンデマンドでレンダリングしてプレビュー表示
      el.emptyState.classList.add('hidden');
      el.previewCanvasWrap.classList.remove('hidden');
      el.downloadBtn.disabled = false;

      rebuildScheduleAndRender();
    } catch (err) {
      console.error(err);
      showError('PDFの読み込みに失敗しました。パスワード保護されているか、破損したファイルの可能性があります。');
    }
  }

  // pdf.jsで特定ページを高解像度Canvasへキャッシュ
  async function getRenderedPageCanvas(pageNum) {
    if (!pageNum || !state.pdfJsDoc) return null;
    if (state.pageCanvases[pageNum]) return state.pageCanvases[pageNum];

    const page = await state.pdfJsDoc.getPage(pageNum);
    const viewport = page.getViewport({ scale: 2.0 });
    const offscreen = document.createElement('canvas');
    offscreen.width = Math.ceil(viewport.width);
    offscreen.height = Math.ceil(viewport.height);
    const ctx = offscreen.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, offscreen.width, offscreen.height);

    await page.render({ canvasContext: ctx, viewport }).promise;
    state.pageCanvases[pageNum] = offscreen;
    return offscreen;
  }

  // 面付けリストを再計算し、セレクタとプレビューを更新
  function rebuildScheduleAndRender() {
    if (!state.pageCount) return;
    const settings = getSettings();
    state.sheets = computeImpositionSheets(state.pageCount, settings.bindingDir, settings.blankPos);

    if (state.currentSheetIdx >= state.sheets.length) {
      state.currentSheetIdx = Math.max(0, state.sheets.length - 1);
    }

    // セレクトボックス更新
    el.sheetSelect.innerHTML = '';
    state.sheets.forEach((item, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      const sideLabel = item.side === 'front' ? '表面' : '裏面';
      const lText = item.leftPage ? `P.${item.leftPage}` : '白紙';
      const rText = item.rightPage ? `P.${item.rightPage}` : '白紙';
      opt.textContent = `シート ${item.sheetNumber} ${sideLabel}（${lText} / ${rText}）`;
      el.sheetSelect.appendChild(opt);
    });
    el.sheetSelect.value = String(state.currentSheetIdx);
    el.sheetSelect.disabled = false;

    updateNavButtons();
    renderCurrentPreview();
  }

  function updateNavButtons() {
    el.prevSheetBtn.disabled = state.currentSheetIdx <= 0;
    el.nextSheetBtn.disabled = state.currentSheetIdx >= state.sheets.length - 1;
  }

  // リアルタイムプレビュー描画
  let renderSeq = 0;
  async function renderCurrentPreview() {
    if (!state.sheets.length) return;
    const currentSeq = ++renderSeq;

    const settings = getSettings();
    const sheetInfo = state.sheets[state.currentSheetIdx];
    const { w: sheetW, h: sheetH } = getOutputPaperSizePt(settings.paperSize);

    // バッジ更新
    const sideText = sheetInfo.side === 'front' ? '表面（オモテ）' : '裏面（ウラ）';
    el.sheetSideBadge.textContent = `シート ${sheetInfo.sheetNumber} / ${state.sheets.length / 2} — ${sideText}`;

    if (sheetInfo.leftPage) {
      el.leftPageBadge.textContent = `左：P.${sheetInfo.leftPage}`;
      el.leftPageBadge.classList.remove('is-blank');
    } else {
      el.leftPageBadge.textContent = '左：白紙（自動補完）';
      el.leftPageBadge.classList.add('is-blank');
    }

    if (sheetInfo.rightPage) {
      el.rightPageBadge.textContent = `右：P.${sheetInfo.rightPage}`;
      el.rightPageBadge.classList.remove('is-blank');
    } else {
      el.rightPageBadge.textContent = '右：白紙（自動補完）';
      el.rightPageBadge.classList.add('is-blank');
    }

    el.guideLegend.classList.toggle('hidden', !settings.showGuides);

    // 必要な2ページを並列でレンダリング取得
    const [leftCanvas, rightCanvas] = await Promise.all([
      getRenderedPageCanvas(sheetInfo.leftPage),
      getRenderedPageCanvas(sheetInfo.rightPage),
    ]);

    if (currentSeq !== renderSeq) return; // 古い非同期描画を破棄

    // プレビューCanvasのサイズ設定（高精細表示）
    const targetMaxPx = 1200;
    const pxScale = Math.min(targetMaxPx / sheetW, targetMaxPx / sheetH, 2.2);
    const canvasW = Math.round(sheetW * pxScale);
    const canvasH = Math.round(sheetH * pxScale);

    const canvas = el.previewCanvas;
    canvas.width = canvasW;
    canvas.height = canvasH;
    const ctx = canvas.getContext('2d');

    // 用紙背景（白）
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvasW, canvasH);

    // 左面描画
    if (leftCanvas) {
      const pPage = state.pdfLibDoc.getPage(sheetInfo.leftPage - 1);
      const raw = pPage.getSize();
      const ang = pPage.getRotation().angle || 0;
      const srcW = ang === 90 || ang === 270 ? raw.height : raw.width;
      const srcH = ang === 90 || ang === 270 ? raw.width : raw.height;
      const pos = computeSlotPlacement(sheetW, sheetH, srcW, srcH, 'left', settings);

      ctx.save();
      // 中央線より右にはみ出さないようクリップ
      ctx.beginPath();
      ctx.rect(0, 0, canvasW / 2, canvasH);
      ctx.clip();
      const drawYTop = (sheetH - pos.y - pos.drawH) * pxScale;
      ctx.drawImage(
        leftCanvas,
        pos.x * pxScale,
        drawYTop,
        pos.drawW * pxScale,
        pos.drawH * pxScale
      );
      ctx.restore();
    }

    // 右面描画
    if (rightCanvas) {
      const pPage = state.pdfLibDoc.getPage(sheetInfo.rightPage - 1);
      const raw = pPage.getSize();
      const ang = pPage.getRotation().angle || 0;
      const srcW = ang === 90 || ang === 270 ? raw.height : raw.width;
      const srcH = ang === 90 || ang === 270 ? raw.width : raw.height;
      const pos = computeSlotPlacement(sheetW, sheetH, srcW, srcH, 'right', settings);

      ctx.save();
      // 中央線より左にはみ出さないようクリップ
      ctx.beginPath();
      ctx.rect(canvasW / 2, 0, canvasW / 2, canvasH);
      ctx.clip();
      const drawYTop = (sheetH - pos.y - pos.drawH) * pxScale;
      ctx.drawImage(
        rightCanvas,
        pos.x * pxScale,
        drawYTop,
        pos.drawW * pxScale,
        pos.drawH * pxScale
      );
      ctx.restore();
    }

    // ガイド線の描画
    if (settings.showGuides) {
      const outerPx = settings.outerMarginMm * MM_TO_PT * pxScale;
      const halfCenterPx = (settings.centerMarginMm * MM_TO_PT * pxScale) / 2;
      const centerX = canvasW / 2;

      ctx.save();

      // 1. 中央余白（ノリ付け領域）の半透明帯
      if (halfCenterPx > 0.5) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.18)';
        ctx.fillRect(centerX - halfCenterPx, 0, halfCenterPx * 2, canvasH);

        ctx.strokeStyle = 'rgba(217, 119, 6, 0.75)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(centerX - halfCenterPx, 0);
        ctx.lineTo(centerX - halfCenterPx, canvasH);
        ctx.moveTo(centerX + halfCenterPx, 0);
        ctx.lineTo(centerX + halfCenterPx, canvasH);
        ctx.stroke();
      }

      // 2. 外周余白ガイド（青い破線）
      if (outerPx > 0.5) {
        ctx.strokeStyle = 'rgba(59, 130, 246, 0.65)';
        ctx.lineWidth = 1.25;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(
          outerPx,
          outerPx,
          Math.max(0, canvasW - outerPx * 2),
          Math.max(0, canvasH - outerPx * 2)
        );
      }

      // 3. 中央折り目線（赤い破線）
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
      ctx.lineWidth = 1.75;
      ctx.setLineDash([8, 5]);
      ctx.beginPath();
      ctx.moveTo(centerX, 0);
      ctx.lineTo(centerX, canvasH);
      ctx.stroke();

      // 4. 用紙フチ枠線
      ctx.setLineDash([]);
      ctx.strokeStyle = 'rgba(51, 65, 85, 0.45)';
      ctx.lineWidth = 2;
      ctx.strokeRect(0, 0, canvasW, canvasH);

      ctx.restore();
    }
  }

  // pdf-libによる面付けPDF生成＆ダウンロード
  async function generateAndDownloadPdf() {
    if (!state.pdfLibDoc || !state.sheets.length) return;

    const originalText = el.downloadBtn.textContent;
    el.downloadBtn.disabled = true;
    el.downloadBtn.textContent = 'PDFを生成中...';
    clearError();

    try {
      const settings = getSettings();
      const { w: sheetW, h: sheetH } = getOutputPaperSizePt(settings.paperSize);

      const srcDoc = await PDFLib.PDFDocument.load(state.pdfBytes);
      const outDoc = await PDFLib.PDFDocument.create();

      // 使用する全ソースページを一度にembed
      const pageIndices = [];
      for (let i = 0; i < state.pageCount; i++) {
        pageIndices.push(i);
      }
      const embeddedPages = await outDoc.embedPdf(srcDoc, pageIndices);

      const drawEmbeddedHalf = (destPage, pageNum, sideSlot) => {
        if (!pageNum) return; // 白紙ページ

        const srcPage = srcDoc.getPage(pageNum - 1);
        const embedded = embeddedPages[pageNum - 1];
        const raw = srcPage.getSize();
        const ang = ((srcPage.getRotation().angle || 0) % 360 + 360) % 360;

        const srcW = ang === 90 || ang === 270 ? raw.height : raw.width;
        const srcH = ang === 90 || ang === 270 ? raw.width : raw.height;

        const pos = computeSlotPlacement(sheetW, sheetH, srcW, srcH, sideSlot, settings);

        // クリップ領域設定（中央の折り目で反対側へのはみ出しを防止）
        const clipX = sideSlot === 'left' ? 0 : sheetW / 2;
        const clipW = sheetW / 2;

        destPage.pushOperators(
          PDFLib.pushGraphicsState(),
          PDFLib.moveTo(clipX, 0),
          PDFLib.lineTo(clipX + clipW, 0),
          PDFLib.lineTo(clipX + clipW, sheetH),
          PDFLib.lineTo(clipX, sheetH),
          PDFLib.closePath(),
          PDFLib.clip(),
          PDFLib.endPath()
        );

        // 元のページ回転角に応じた描画座標・サイズ調整
        let drawX = pos.x;
        let drawY = pos.y;
        let optW = pos.drawW;
        let optH = pos.drawH;
        let rotDeg = 0;

        if (ang === 90) {
          rotDeg = -90;
          optW = pos.drawH;
          optH = pos.drawW;
          drawX = pos.x;
          drawY = pos.y + pos.drawH;
        } else if (ang === 180) {
          rotDeg = 180;
          drawX = pos.x + pos.drawW;
          drawY = pos.y + pos.drawH;
        } else if (ang === 270) {
          rotDeg = 90;
          optW = pos.drawH;
          optH = pos.drawW;
          drawX = pos.x + pos.drawW;
          drawY = pos.y;
        }

        destPage.drawPage(embedded, {
          x: drawX,
          y: drawY,
          width: optW,
          height: optH,
          rotate: PDFLib.degrees(rotDeg),
        });

        destPage.pushOperators(PDFLib.popGraphicsState());
      };

      for (const sheet of state.sheets) {
        const destPage = outDoc.addPage([sheetW, sheetH]);
        drawEmbeddedHalf(destPage, sheet.leftPage, 'left');
        drawEmbeddedHalf(destPage, sheet.rightPage, 'right');
      }

      const outBytes = await outDoc.save();
      const blob = new Blob([outBytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);

      const baseName = state.fileName.replace(/\.pdf$/i, '') || 'booklet';
      const a = document.createElement('a');
      a.href = url;
      a.download = `${baseName}_中綴じ.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();

      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      console.error(err);
      showError('PDFの生成中にエラーが発生しました。');
    } finally {
      el.downloadBtn.disabled = false;
      el.downloadBtn.textContent = originalText;
    }
  }

  // イベント登録
  // ドラッグ＆ドロップ
  el.dropZone.addEventListener('click', () => el.fileInput.click());
  el.dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      el.fileInput.click();
    }
  });
  el.changeFileBtn.addEventListener('click', () => el.fileInput.click());

  el.fileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) loadPdfFile(file);
    el.fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    el.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.dropZone.classList.add('drag-over');
    });
  });

  ['dragleave', 'drop'].forEach((evt) => {
    el.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      el.dropZone.classList.remove('drag-over');
    });
  });

  el.dropZone.addEventListener('drop', (e) => {
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) loadPdfFile(file);
  });

  // 綴じ方向・白紙位置変更（ページ順が変わる）
  document.querySelectorAll('input[name="bindingDir"]').forEach((radio) => {
    radio.addEventListener('change', rebuildScheduleAndRender);
  });
  document.querySelectorAll('input[name="blankPos"]').forEach((radio) => {
    radio.addEventListener('change', rebuildScheduleAndRender);
  });

  // プリセットボタン
  el.presetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.preset;
      const preset = PRESETS[key];
      if (!preset) return;

      el.presetBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');

      el.centerMargin.value = preset.centerMargin;
      el.outerMargin.value = preset.outerMargin;
      el.scalePercent.value = preset.scalePercent;
      el.bleedOffset.value = preset.bleedOffset;

      renderCurrentPreview();
    });
  });

  // 詳細微調整・用紙サイズ・ガイド表示（レイアウトのみ変わる）
  function syncPresetHighlight() {
    const cm = parseFloat(el.centerMargin.value);
    const om = parseFloat(el.outerMargin.value);
    const sc = parseFloat(el.scalePercent.value);
    const bo = parseFloat(el.bleedOffset.value);

    el.presetBtns.forEach((btn) => {
      const p = PRESETS[btn.dataset.preset];
      const match =
        p &&
        p.centerMargin === cm &&
        p.outerMargin === om &&
        p.scalePercent === sc &&
        p.bleedOffset === bo;
      btn.classList.toggle('active', Boolean(match));
    });
  }

  [el.centerMargin, el.outerMargin, el.scalePercent, el.bleedOffset].forEach((input) => {
    input.addEventListener('input', () => {
      syncPresetHighlight();
      renderCurrentPreview();
    });
  });

  el.paperSize.addEventListener('change', renderCurrentPreview);
  el.showGuides.addEventListener('change', renderCurrentPreview);

  // プレビューシート切り替え
  el.prevSheetBtn.addEventListener('click', () => {
    if (state.currentSheetIdx > 0) {
      state.currentSheetIdx--;
      el.sheetSelect.value = String(state.currentSheetIdx);
      updateNavButtons();
      renderCurrentPreview();
    }
  });

  el.nextSheetBtn.addEventListener('click', () => {
    if (state.currentSheetIdx < state.sheets.length - 1) {
      state.currentSheetIdx++;
      el.sheetSelect.value = String(state.currentSheetIdx);
      updateNavButtons();
      renderCurrentPreview();
    }
  });

  el.sheetSelect.addEventListener('change', () => {
    state.currentSheetIdx = parseInt(el.sheetSelect.value, 10) || 0;
    updateNavButtons();
    renderCurrentPreview();
  });

  // ダウンロード
  el.downloadBtn.addEventListener('click', generateAndDownloadPdf);
})();