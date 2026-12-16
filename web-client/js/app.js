// Meikova Relay Enterprise — Ambient Instrument Web Application
(function () {
  'use strict';
  // PWA Cache Storage Purge on Version Bump
  try {
    const PWA_VER = '1.14.8';
    const lastPwaVer = localStorage.getItem('meikova_pwa_ver');
    if (lastPwaVer && lastPwaVer !== PWA_VER && 'caches' in window) {
      localStorage.setItem('meikova_pwa_ver', PWA_VER);
      caches.keys().then(names => Promise.all(names.map(n => caches.delete(n))));
    } else if (!lastPwaVer) {
      localStorage.setItem('meikova_pwa_ver', PWA_VER);
    }
  } catch (_) {}


  // Synchronize true viewport height for iOS Safari & PWA standalone (WebKit Bug 244501 override)
  function syncTrueViewportHeight() {
    const vh = window.innerHeight;
    document.documentElement.style.setProperty('--vh', `${vh}px`);
  }
  syncTrueViewportHeight();
  window.addEventListener('DOMContentLoaded', syncTrueViewportHeight);
  window.addEventListener('load', syncTrueViewportHeight);
  window.addEventListener('orientationchange', () => setTimeout(syncTrueViewportHeight, 200));

  // Reset viewport zoom/scroll when input loses focus (iOS Safari zoom-in fix)
  document.addEventListener('focusout', (e) => {
    if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) {
      window.scrollTo(0, 0);
      document.body.scrollTop = 0;
      document.body.scrollLeft = 0;
      document.documentElement.scrollLeft = 0;
      const meta = document.querySelector('meta[name="viewport"]');
      if (meta) {
        meta.setAttribute('content', 'width=device-width, initial-scale=1.0, maximum-scale=1.0');
        setTimeout(() => {
          meta.setAttribute('content', 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover');
        }, 60);
      }
    }
  });

  // --- DOM Navigation & Views ---
  const mainNav = document.getElementById('mainNav');
  const authSection = document.getElementById('authSection');
  const dashboardSection = document.getElementById('dashboardSection');
  const remoteSection = document.getElementById('remoteSection');
  const terminalSection = document.getElementById('terminalSection');
  const tasksSection = document.getElementById('tasksSection');
  const shelfDrawer = document.getElementById('shelfDrawer');
  const filesSection = document.getElementById('filesSection');
  const explorerDrivesRow = document.getElementById('explorerDrivesRow');
  const explorerBreadcrumbs = document.getElementById('explorerBreadcrumbs');
  const explorerPathInputWrap = document.getElementById('explorerPathInputWrap');
  const explorerDirectPathInput = document.getElementById('explorerDirectPathInput');
  const btnTogglePathInput = document.getElementById('btnTogglePathInput');
  const btnGoDirectPath = document.getElementById('btnGoDirectPath');
  const btnCancelDirectPath = document.getElementById('btnCancelDirectPath');
  const btnExpUp = document.getElementById('btnExpUp');
  const btnExpRefresh = document.getElementById('btnExpRefresh');
  const btnExpNewFolder = document.getElementById('btnExpNewFolder');
  const btnExpUpload = document.getElementById('btnExpUpload');
  const btnExpPaste = document.getElementById('btnExpPaste');
  const expPasteLabel = document.getElementById('expPasteLabel');
  let explorerClipboard = null; // { action: 'copy' | 'cut', path: string, name: string }

  function updatePasteButtonState() {
    if (!btnExpPaste) return;
    if (explorerClipboard && explorerClipboard.path) {
      btnExpPaste.classList.remove('hidden');
      if (expPasteLabel) {
        const actionText = explorerClipboard.action === 'copy' ? (t('files.btn_paste') || 'Dán') : 'Chuyển';
        expPasteLabel.textContent = `${actionText} (${explorerClipboard.name})`;
      }
      btnExpPaste.title = explorerClipboard.action === 'copy'
        ? `Dán tệp đã chép: ${explorerClipboard.name}`
        : `Di chuyển tệp đã cắt: ${explorerClipboard.name}`;
    } else {
      btnExpPaste.classList.add('hidden');
      if (expPasteLabel) expPasteLabel.textContent = t('files.btn_paste') || 'Dán';
      btnExpPaste.title = t('files.btn_paste_title') || 'Dán tệp/thư mục vào đây';
    }
  }

  function executePasteAction() {
    if (!remoteCurrentPath) {
      showToast(t('toast.select_dest_folder'), 'info');
      return;
    }
    if (!explorerClipboard || !explorerClipboard.path) {
      showToast(t('toast.clip_empty_action'), 'info');
      return;
    }
    if (explorerClipboard.action === 'copy') {
      ws.send(JSON.stringify({
        type: 'file_copy_request',
        src_path: explorerClipboard.path,
        dst_dir: remoteCurrentPath
      }));
      showToast(t('toast.copying_item', { name: explorerClipboard.name }), 'info');
    } else if (explorerClipboard.action === 'cut') {
      ws.send(JSON.stringify({
        type: 'file_move_request',
        src_path: explorerClipboard.path,
        dst_dir: remoteCurrentPath
      }));
      showToast(t('toast.moving_item', { name: explorerClipboard.name }), 'info');
    }
  }

  if (btnExpPaste) {
    btnExpPaste.addEventListener('click', executePasteAction);
  }

  const expFileInput = document.getElementById('expFileInput');
  const explorerSearchInput = document.getElementById('explorerSearchInput');
  const btnModeList = document.getElementById('btnModeList');
  const btnModeGrid = document.getElementById('btnModeGrid');
  const expTransferProgress = document.getElementById('expTransferProgress');
  const expTransferLabel = document.getElementById('expTransferLabel');
  const expTransferPercent = document.getElementById('expTransferPercent');
  const expTransferFill = document.getElementById('expTransferFill');
  const explorerDropTarget = document.getElementById('explorerDropTarget');
  const explorerListContainer = document.getElementById('explorerListContainer');
  const explorerTableBody = document.getElementById('explorerTableBody');
  const explorerGridContainer = document.getElementById('explorerGridContainer');
  const expStatusCount = document.getElementById('expStatusCount');
  const expStatusSize = document.getElementById('expStatusSize');
  const btnExpandExplorer = document.getElementById('btnExpandExplorer');

  let currentExplorerItems = [];
  let currentExplorerDrives = [];
  let explorerViewMode = 'list';
  let remoteParentPath = '';

  // --- Online File Editor DOM ---
  const fileEditorModal = document.getElementById('fileEditorModal');
  const editorFileName = document.getElementById('editorFileName');
  const editorFilePath = document.getElementById('editorFilePath');
  const editorDirtyBadge = document.getElementById('editorDirtyBadge');
  const editorEncodingBadge = document.getElementById('editorEncodingBadge');
  const editorWrapCheckbox = document.getElementById('editorWrapCheckbox');
  const btnSaveFile = document.getElementById('btnSaveFile');
  const btnCloseFileEditor = document.getElementById('btnCloseFileEditor');
  const fileEditorTextarea = document.getElementById('fileEditorTextarea');
  const editorCursorPos = document.getElementById('editorCursorPos');
  const editorStats = document.getElementById('editorStats');
  const editorSaveTime = document.getElementById('editorSaveTime');

  let currentEditingFilePath = '';
  let currentEditorOriginalContent = '';

  // --- Auth DOM ---
  const authTabs = document.getElementById('authTabs');
  const authForm = document.getElementById('authForm');
  const authUsername = document.getElementById('authUsername');
  const authPassword = document.getElementById('authPassword');
  const btnSubmitAuth = document.getElementById('btnSubmitAuth');
  const authError = document.getElementById('authError');
  const userBadge = document.getElementById('userBadge');
  const userNameDisplay = document.getElementById('userNameDisplay');
  const btnLogout = document.getElementById('btnLogout');

  // --- Dashboard DOM ---
  const deviceGrid = document.getElementById('deviceGrid');
  const btnOpenLinkModal = document.getElementById('btnOpenLinkModal');
  const btnQuickConnect = document.getElementById('btnQuickConnect');
  const quickConnectModal = document.getElementById('quickConnectModal');
  const quickConnectForm = document.getElementById('quickConnectForm');
  const btnCancelQC = document.getElementById('btnCancelQC');
  const qcRelayUrl = document.getElementById('qcRelayUrl');
  const qcRoomId = document.getElementById('qcRoomId');
  const qcPin = document.getElementById('qcPin');

  // --- Remote Canvas & Viewport DOM ---
  const viewportBox = document.getElementById('viewportBox');
  const remoteCanvas = document.getElementById('remoteCanvas');
  const ctx = remoteCanvas.getContext('2d', { alpha: false, desynchronized: true }) || remoteCanvas.getContext('2d');
  const laserCanvas = document.getElementById('laserCanvas');
  const laserCtx = laserCanvas.getContext('2d');
  const monitorGrid = document.getElementById('monitorGrid');
  const btnToggleGrid = document.getElementById('btnToggleGrid');
  const gridControls = document.getElementById('gridControls');
  const btnGridSideBySide = document.getElementById('btnGridSideBySide');
  const btnGridInvert = document.getElementById('btnGridInvert');
  const btnGridStacked = document.getElementById('btnGridStacked');

  let isGridMode = false;
  let gridLayoutMode = 'side-by-side'; // 'side-by-side' | 'stacked'
  let hostMonitors = [];
  let gridMonitorOrder = [];
  let monitorTileMap = new Map(); // id -> { tile, canvas, ctx, mon }

  // --- Mobile Controls & Virtual Keyboard DOM ---
  const mobileVirtualInput = document.getElementById('mobileVirtualInput');
  const mobileQuickKeysBar = document.getElementById('mobileQuickKeysBar');
  const btnCloseQuickKeys = document.getElementById('btnCloseQuickKeys');
  const btnMobileImmersiveExit = document.getElementById('btnMobileImmersiveExit');
  const btnMobileKeyboard = document.getElementById('btnMobileKeyboard');
  const btnMobileQuickKeysToggle = document.getElementById('btnMobileQuickKeysToggle');
  const btnMobileTouchMode = document.getElementById('btnMobileTouchMode');
  const touchModeLabel = document.getElementById('touchModeLabel');
  const btnMobileRightClick = document.getElementById('btnMobileRightClick');
  const keyboardMenuDropdown = document.getElementById('keyboardMenuDropdown');
  const btnOptPhoneKeyboard = document.getElementById('btnOptPhoneKeyboard');
  const btnOptVirtualOSK = document.getElementById('btnOptVirtualOSK');
  const checkPhoneKeyboard = document.getElementById('checkPhoneKeyboard');
  const checkVirtualOSK = document.getElementById('checkVirtualOSK');
  const keyboardCurrentLabel = document.getElementById('keyboardCurrentLabel');
  const btnCloseOSK = document.getElementById('btnCloseOSK');

  const roStatus = document.getElementById('roStatus');
  const roTr = document.getElementById('ro-tr');
  const metricPing = document.getElementById('metricPing');
  const metricFps = document.getElementById('metricFps');
  const metricRes = document.getElementById('metricRes');
  const sparklineCanvas = document.getElementById('sparklineCanvas');
  const sparkCtx = sparklineCanvas ? sparklineCanvas.getContext('2d') : null;
  const pingSamples = [];
  const toastContainer = document.getElementById('toastContainer');

  function resetSessionMetrics() {
    if (metricPing) metricPing.textContent = '--';
    if (metricFps) metricFps.textContent = '--';
    if (metricRes) metricRes.textContent = '--';
    pingSamples.length = 0;
    if (typeof smoothedDisplayFps !== 'undefined') smoothedDisplayFps = 0;
    if (typeof frameCount !== 'undefined') frameCount = 0;
    if (typeof lastFpsUpdate !== 'undefined') lastFpsUpdate = performance.now();
    if (sparkCtx && sparklineCanvas) {
      sparkCtx.clearRect(0, 0, sparklineCanvas.width, sparklineCanvas.height);
    }
  }

  function showToast(message, type = 'info', duration = 3500) {
    if (!toastContainer) return;
    const isToastEnabled = localStorage.getItem('meikova_toast_enabled') !== 'false';
    if (!isToastEnabled && type !== 'error') {
      return;
    }
    const resolvedMsg = (window.MeikovaI18n && typeof window.MeikovaI18n.t === 'function')
      ? window.MeikovaI18n.t(message)
      : message;
    const toast = document.createElement('div');
    toast.className = `toast toast--${type}`;
    
    let iconSvg = '';
    if (type === 'success') {
      iconSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';
    } else if (type === 'error') {
      iconSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';
    } else {
      iconSvg = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>';
    }

    toast.innerHTML = `${iconSvg}<span>${escapeHtml(resolvedMsg)}</span>`;
    toastContainer.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(12px) scale(0.96)';
      setTimeout(() => toast.remove(), 250);
    }, duration);
  }

  function showConfirmModal({
    title = '',
    message = '',
    confirmText = '',
    cancelText = '',
    danger = false
  } = {}) {
    return new Promise((resolve) => {
      const modal = document.getElementById('modalConfirmDialog');
      const titleEl = document.getElementById('confirmDialogTitle');
      const msgEl = document.getElementById('confirmDialogMessage');
      const btnConfirm = document.getElementById('confirmDialogBtnConfirm');
      const btnCancel = document.getElementById('confirmDialogBtnCancel');
      const iconWrap = document.getElementById('confirmDialogIconWrap');
      const iconCheck = document.getElementById('confirmDialogIconCheck');
      const iconAlert = document.getElementById('confirmDialogIconAlert');
      const inputWrap = document.getElementById('confirmDialogInputWrap');
      if (inputWrap) inputWrap.classList.add('hidden');

      if (!modal) {
        resolve(true);
        return;
      }

      if (titleEl) titleEl.textContent = title || t('dialog.confirm_title') || 'Xác nhận';
      if (msgEl) msgEl.textContent = message;
      if (btnConfirm) {
        btnConfirm.textContent = confirmText || t('dialog.btn_confirm') || 'Đồng ý';
        if (danger) {
          btnConfirm.style.background = '#EF4444';
          btnConfirm.style.borderColor = '#EF4444';
          btnConfirm.style.boxShadow = '0 0 16px rgba(239, 68, 68, 0.4)';
        } else {
          btnConfirm.style.background = '';
          btnConfirm.style.borderColor = '';
          btnConfirm.style.boxShadow = '';
        }
      }
      if (btnCancel) {
        btnCancel.textContent = cancelText || t('dialog.btn_cancel') || 'Hủy';
        btnCancel.classList.remove('hidden');
      }

      if (danger) {
        if (iconWrap) {
          iconWrap.style.background = 'rgba(239, 68, 68, 0.12)';
          iconWrap.style.color = '#EF4444';
        }
        if (iconCheck) iconCheck.classList.add('hidden');
        if (iconAlert) iconAlert.classList.remove('hidden');
      } else {
        if (iconWrap) {
          iconWrap.style.background = 'rgba(34, 197, 94, 0.12)';
          iconWrap.style.color = '#22C55E';
        }
        if (iconCheck) iconCheck.classList.remove('hidden');
        if (iconAlert) iconAlert.classList.add('hidden');
      }

      modal.classList.remove('hidden');

      function cleanup(res) {
        modal.classList.add('hidden');
        btnConfirm?.removeEventListener('click', onConfirm);
        btnCancel?.removeEventListener('click', onCancel);
        window.removeEventListener('keydown', onKeyDown);
        modal.removeEventListener('click', onBackdrop);
        resolve(res);
      }

      function onConfirm(e) {
        e.stopPropagation();
        cleanup(true);
      }

      function onCancel(e) {
        e.stopPropagation();
        cleanup(false);
      }

      function onKeyDown(e) {
        if (e.key === 'Escape') {
          e.stopPropagation();
          cleanup(false);
        } else if (e.key === 'Enter') {
          e.stopPropagation();
          cleanup(true);
        }
      }

      function onBackdrop(e) {
        if (e.target === modal) {
          cleanup(false);
        }
      }

      btnConfirm?.addEventListener('click', onConfirm);
      btnCancel?.addEventListener('click', onCancel);
      window.addEventListener('keydown', onKeyDown);
      modal.addEventListener('click', onBackdrop);
      btnConfirm?.focus();
    });
  }

  function showAlertModal({
    title = '',
    message = '',
    okText = ''
  } = {}) {
    return new Promise((resolve) => {
      const modal = document.getElementById('modalConfirmDialog');
      const titleEl = document.getElementById('confirmDialogTitle');
      const msgEl = document.getElementById('confirmDialogMessage');
      const btnConfirm = document.getElementById('confirmDialogBtnConfirm');
      const btnCancel = document.getElementById('confirmDialogBtnCancel');
      const iconWrap = document.getElementById('confirmDialogIconWrap');
      const iconCheck = document.getElementById('confirmDialogIconCheck');
      const iconAlert = document.getElementById('confirmDialogIconAlert');
      const inputWrap = document.getElementById('confirmDialogInputWrap');
      if (inputWrap) inputWrap.classList.add('hidden');

      if (!modal) {
        resolve();
        return;
      }

      if (titleEl) titleEl.textContent = title || t('dialog.alert_title') || 'Thông báo';
      if (msgEl) msgEl.textContent = message;
      if (btnConfirm) {
        btnConfirm.textContent = okText || t('dialog.btn_ok') || 'Đã hiểu';
        btnConfirm.style.background = '';
        btnConfirm.style.borderColor = '';
        btnConfirm.style.boxShadow = '';
      }
      if (btnCancel) {
        btnCancel.classList.add('hidden');
      }

      if (iconWrap) {
        iconWrap.style.background = 'rgba(131, 232, 172, 0.12)';
        iconWrap.style.color = '#83E8AC';
      }
      if (iconCheck) iconCheck.classList.remove('hidden');
      if (iconAlert) iconAlert.classList.add('hidden');

      modal.classList.remove('hidden');

      function cleanup() {
        modal.classList.add('hidden');
        btnConfirm?.removeEventListener('click', onConfirm);
        window.removeEventListener('keydown', onKeyDown);
        modal.removeEventListener('click', onBackdrop);
        resolve();
      }

      function onConfirm(e) {
        e.stopPropagation();
        cleanup();
      }

      function onKeyDown(e) {
        if (e.key === 'Escape' || e.key === 'Enter') {
          e.stopPropagation();
          cleanup();
        }
      }

      function onBackdrop(e) {
        if (e.target === modal) {
          cleanup();
        }
      }

      btnConfirm?.addEventListener('click', onConfirm);
      window.addEventListener('keydown', onKeyDown);
      modal.addEventListener('click', onBackdrop);
      btnConfirm?.focus();
    });
  }

  function showPromptModal({
    title = '',
    message = '',
    defaultValue = '',
    placeholder = '',
    confirmText = '',
    cancelText = ''
  } = {}) {
    return new Promise((resolve) => {
      const modal = document.getElementById('modalConfirmDialog');
      const titleEl = document.getElementById('confirmDialogTitle');
      const msgEl = document.getElementById('confirmDialogMessage');
      const btnConfirm = document.getElementById('confirmDialogBtnConfirm');
      const btnCancel = document.getElementById('confirmDialogBtnCancel');
      const iconWrap = document.getElementById('confirmDialogIconWrap');
      const iconCheck = document.getElementById('confirmDialogIconCheck');
      const iconAlert = document.getElementById('confirmDialogIconAlert');
      const inputWrap = document.getElementById('confirmDialogInputWrap');
      const inputEl = document.getElementById('confirmDialogInput');

      if (!modal) {
        resolve(null);
        return;
      }

      if (titleEl) titleEl.textContent = title || t('dialog.confirm_title') || 'Nhập thông tin';
      if (msgEl) msgEl.textContent = message;
      if (inputWrap) inputWrap.classList.remove('hidden');
      if (inputEl) {
        inputEl.value = defaultValue || '';
        inputEl.placeholder = placeholder || '';
      }

      if (btnConfirm) {
        btnConfirm.textContent = confirmText || t('dialog.btn_confirm') || 'Đồng ý';
        btnConfirm.style.background = '';
        btnConfirm.style.borderColor = '';
        btnConfirm.style.boxShadow = '';
      }
      if (btnCancel) {
        btnCancel.textContent = cancelText || t('dialog.btn_cancel') || 'Hủy';
        btnCancel.classList.remove('hidden');
      }

      if (iconWrap) {
        iconWrap.style.background = 'rgba(131, 232, 172, 0.12)';
        iconWrap.style.color = '#83E8AC';
      }
      if (iconCheck) iconCheck.classList.remove('hidden');
      if (iconAlert) iconAlert.classList.add('hidden');

      modal.classList.remove('hidden');

      function cleanup(res) {
        modal.classList.add('hidden');
        if (inputWrap) inputWrap.classList.add('hidden');
        btnConfirm?.removeEventListener('click', onConfirm);
        btnCancel?.removeEventListener('click', onCancel);
        window.removeEventListener('keydown', onKeyDown);
        modal.removeEventListener('click', onBackdrop);
        resolve(res);
      }

      function onConfirm(e) {
        e.stopPropagation();
        cleanup(inputEl ? inputEl.value.trim() : '');
      }

      function onCancel(e) {
        e.stopPropagation();
        cleanup(null);
      }

      function onKeyDown(e) {
        if (e.key === 'Escape') {
          e.stopPropagation();
          cleanup(null);
        } else if (e.key === 'Enter') {
          e.stopPropagation();
          cleanup(inputEl ? inputEl.value.trim() : '');
        }
      }

      function onBackdrop(e) {
        if (e.target === modal) {
          cleanup(null);
        }
      }

      btnConfirm?.addEventListener('click', onConfirm);
      btnCancel?.addEventListener('click', onCancel);
      window.addEventListener('keydown', onKeyDown);
      modal.addEventListener('click', onBackdrop);
      setTimeout(() => {
        inputEl?.focus();
        inputEl?.select();
      }, 50);
    });
  }

  function recordPingSample(rtt) {
    pingSamples.push(rtt);
    if (pingSamples.length > 16) pingSamples.shift();
    drawSparkline();
  }

  function drawSparkline() {
    if (!sparkCtx || !sparklineCanvas) return;
    const w = sparklineCanvas.width;
    const h = sparklineCanvas.height;
    sparkCtx.clearRect(0, 0, w, h);

    // Subtle center reference track so the HUD widget always looks like a telemetry scope
    sparkCtx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
    sparkCtx.lineWidth = 1;
    sparkCtx.beginPath();
    sparkCtx.moveTo(0, Math.round(h / 2));
    sparkCtx.lineTo(w, Math.round(h / 2));
    sparkCtx.stroke();

    const samples = pingSamples.length >= 2 ? pingSamples : (pingSamples.length === 1 ? [pingSamples[0], pingSamples[0]] : [12, 12, 12]);
    const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
    const maxVal = Math.max(avg + 15, ...samples);
    const minVal = Math.max(0, Math.min(avg - 15, ...samples));
    const range = Math.max(10, maxVal - minVal);

    const pts = samples.map((val, i) => {
      const x = (i / Math.max(1, samples.length - 1)) * w;
      const norm = (val - minVal) / range;
      const y = Math.max(2, Math.min(h - 2, h - norm * (h - 4) - 2));
      return { x, y };
    });

    // Soft area fill under sparkline
    const grad = sparkCtx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(34, 197, 94, 0.35)');
    grad.addColorStop(1, 'rgba(34, 197, 94, 0.0)');
    sparkCtx.fillStyle = grad;
    sparkCtx.beginPath();
    sparkCtx.moveTo(pts[0].x, h);
    pts.forEach(p => sparkCtx.lineTo(p.x, p.y));
    sparkCtx.lineTo(pts[pts.length - 1].x, h);
    sparkCtx.closePath();
    sparkCtx.fill();

    // Crisp signal line
    sparkCtx.strokeStyle = '#22c55e';
    sparkCtx.lineWidth = 1.5;
    sparkCtx.lineJoin = 'round';
    sparkCtx.beginPath();
    pts.forEach((p, i) => {
      if (i === 0) sparkCtx.moveTo(p.x, p.y);
      else sparkCtx.lineTo(p.x, p.y);
    });
    sparkCtx.stroke();
  }

  // --- Floating Deck Controls DOM ---
  const floatingDeck = document.getElementById('floatingDeck');
  const monitorSelector = document.getElementById('monitorSelector');
  const btnMonitorMenu = document.getElementById('btnMonitorMenu');
  const monitorCurrentLabel = document.getElementById('monitorCurrentLabel');
  const monitorMenuDropdown = document.getElementById('monitorMenuDropdown');
  const monitorMenuList = document.getElementById('monitorMenuList');
  const qualitySelector = document.getElementById('qualitySelector');
  let hasUserManuallySelectedQuality = false;
  const btnQualityMenu = document.getElementById('btnQualityMenu');
  const btnProtocolMenu = document.getElementById('btnProtocolMenu');
  const protocolCurrentLabel = document.getElementById('protocolCurrentLabel');
  const protocolMenuDropdown = document.getElementById('protocolMenuDropdown');
  const btnRefreshProtocols = document.getElementById('btnRefreshProtocols');
  const protoBadgeRdp = document.getElementById('protoBadgeRdp');
  const protoDescRdp = document.getElementById('protoDescRdp');
  const btnDownloadRdp = document.getElementById('btnDownloadRdp');
  const protoBadgeSsh = document.getElementById('protoBadgeSsh');
  const protoDescSsh = document.getElementById('protoDescSsh');
  const btnCopySshCmd = document.getElementById('btnCopySshCmd');
  const protoBadgeFile = document.getElementById('protoBadgeFile');
  const protoDescFile = document.getElementById('protoDescFile');
  const protoModeAuto = document.getElementById('protoModeAuto');
  const protoModeBypass = document.getElementById('protoModeBypass');
  const protoModeNative = document.getElementById('protoModeNative');
  let currentProtocolMatrix = null;
  let protocolRoutingMode = 'auto'; // 'auto' | 'bypass' | 'native'
  const qualityCurrentLabel = document.getElementById('qualityCurrentLabel');
  const qualityMenuDropdown = document.getElementById('qualityMenuDropdown');
  const btnResolutionMenu = document.getElementById('btnResolutionMenu');
  const resolutionCurrentLabel = document.getElementById('resolutionCurrentLabel');
  const resolutionMenuDropdown = document.getElementById('resolutionMenuDropdown');
  const vdDisplayBadge = document.getElementById('vdDisplayBadge');
  const btnInstallVDisplay = document.getElementById('btnInstallVDisplay');
  const vdAudioBadge = document.getElementById('vdAudioBadge');
  const btnInstallVAudio = document.getElementById('btnInstallVAudio');
  const btnSyncDisplay = document.getElementById('btnSyncDisplay');
  const btnScaleToggle = document.getElementById('btnScaleToggle');
  const pixelIndicatorBadge = document.getElementById('pixelIndicatorBadge');
  const pixelIndicatorText = document.getElementById('pixelIndicatorText');
  const btnFullscreen = document.getElementById('btnFullscreen');
  const btnDeckDisplayMode = document.getElementById('btnDeckDisplayMode');
  const deckIconBottom = document.getElementById('deckIconBottom');
  const deckIconTopPinned = document.getElementById('deckIconTopPinned');
  const deckIconTopUnpinned = document.getElementById('deckIconTopUnpinned');
  const btnDeckPinQuick = document.getElementById('btnDeckPinQuick');
  const deckSvgPinActive = document.getElementById('deckSvgPinActive');
  const deckSvgPinInactive = document.getElementById('deckSvgPinInactive');
  const deckTopTrigger = document.getElementById('deckTopTrigger');
  const deckModeDropdown = document.getElementById('deckModeDropdown');
  const checkModeBottom = document.getElementById('checkModeBottom');
  const checkModeTopPinned = document.getElementById('checkModeTopPinned');
  const checkModeTopUnpinned = document.getElementById('checkModeTopUnpinned');
  const btnToggleLaser = document.getElementById('btnToggleLaser');
  const btnRecord = document.getElementById('btnRecord');
  const btnToggleCam = document.getElementById('btnToggleCam');
  const camSvgOff = document.getElementById('camSvgOff');
  const camSvgOn = document.getElementById('camSvgOn');
  const webcamContainer = document.getElementById('webcamContainer');
  const webcamVideo = document.getElementById('webcamVideo');
  const btnScreenshot = document.getElementById('btnScreenshot');
  const btnToggleAudio = document.getElementById('btnToggleAudio');
  const audioSvgMuted = document.getElementById('audioSvgMuted');
  const audioSvgPlaying = document.getElementById('audioSvgPlaying');
  const btnToggleMic = document.getElementById('btnToggleMic');
  const micSvgMuted = document.getElementById('micSvgMuted');
  const micSvgActive = document.getElementById('micSvgActive');
  const btnToggleOSK = document.getElementById('btnToggleOSK');
  const oskOverlay = document.getElementById('oskOverlay');
  const btnPowerMenu = document.getElementById('btnPowerMenu');
  const powerMenuDropdown = document.getElementById('powerMenuDropdown');
  const btnOpenShelf = document.getElementById('btnOpenShelf');
  const btnCloseShelf = document.getElementById('btnCloseShelf');
  const btnDisconnect = document.getElementById('btnDisconnect');

  // --- Terminal View DOM ---
  const terminalScreen = document.getElementById('terminalScreen');
  const terminalOutput = document.getElementById('terminalOutput');
  const terminalCmdInput = document.getElementById('terminalCmdInput');
  const terminalInputEcho = document.getElementById('terminalInputEcho');
  const terminalStatusBadge = document.getElementById('terminalStatusBadge');
  const btnClearTerminal = document.getElementById('btnClearTerminal');

  // --- Task Manager DOM ---
  const btnRefreshTasks = document.getElementById('btnRefreshTasks');
  const ramValue = document.getElementById('ramValue');
  const ramGaugeBar = document.getElementById('ramGaugeBar');
  const ramSub = document.getElementById('ramSub');
  const diskCValue = document.getElementById('diskCValue');
  const diskCGaugeBar = document.getElementById('diskCGaugeBar');
  const diskCSub = document.getElementById('diskCSub');
  const processSearchInput = document.getElementById('processSearchInput');
  const processTableBody = document.getElementById('processTableBody');
  
  // --- Audit View DOM ---
  const auditSection = document.getElementById('auditSection');
  const auditTableBody = document.getElementById('auditTableBody');
  const auditSearchInput = document.getElementById('auditSearchInput');
  const auditActionFilter = document.getElementById('auditActionFilter');
  const btnRefreshAudit = document.getElementById('btnRefreshAudit');
  const btnExportAuditCsv = document.getElementById('btnExportAuditCsv');
  const btnAuditPrev = document.getElementById('btnAuditPrev');
  const btnAuditNext = document.getElementById('btnAuditNext');
  const auditPageSummary = document.getElementById('auditPageSummary');
  const auditPageIndicator = document.getElementById('auditPageIndicator');

  // --- Shelf Drawer DOM ---
  const shelfTabs = document.getElementById('shelfTabs');
  const shelfFilesTab = document.getElementById('shelfFilesTab');
  const shelfClipboardTab = document.getElementById('shelfClipboardTab');
  const fileDropzone = document.getElementById('fileDropzone');
  const fileInput = document.getElementById('fileInput');
  const uploadProgressContainer = document.getElementById('uploadProgressContainer');
  const uploadFileName = document.getElementById('uploadFileName');
  const uploadPercent = document.getElementById('uploadPercent');
  const uploadProgressBar = document.getElementById('uploadProgressBar');
  const btnBrowseUp = document.getElementById('btnBrowseUp');
  const currentFolderPath = document.getElementById('currentFolderPath');
  const remoteFolderList = document.getElementById('remoteFolderList');
  const clipboardViewer = document.getElementById('clipboardViewer');
  const btnPushClipboard = document.getElementById('btnPushClipboard');
  const btnTypeDirect = document.getElementById('btnTypeDirect');
  const btnToggleBlockInput = document.getElementById('btnToggleBlockInput');

  // --- Advanced Utilities DOM ---
  const btnToggleCurtain = document.getElementById('btnToggleCurtain');
  const curtainSvgOff = document.getElementById('curtainSvgOff');
  const curtainSvgOn = document.getElementById('curtainSvgOn');
  const btnToggleWhiteboard = document.getElementById('btnToggleWhiteboard');
  const whiteboardCanvas = document.getElementById('whiteboardCanvas');
  const wbCtx = whiteboardCanvas ? whiteboardCanvas.getContext('2d') : null;
  const whiteboardToolbar = document.getElementById('whiteboardToolbar');
  const btnWbLaserFade = document.getElementById('btnWbLaserFade');
  const btnWbClearAll = document.getElementById('btnWbClearAll');
  const btnSnippetsMenu = document.getElementById('btnSnippetsMenu');
  const snippetsMenuDropdown = document.getElementById('snippetsMenuDropdown');
  const btnShortcutsMenu = document.getElementById('btnShortcutsMenu');
  const shortcutsMenuDropdown = document.getElementById('shortcutsMenuDropdown');
  const btnMoreToolsMenu = document.getElementById('btnMoreToolsMenu');
  const moreToolsMenuDropdown = document.getElementById('moreToolsMenuDropdown');
  const toolsActiveIndicator = document.getElementById('toolsActiveIndicator');
  const btnDropdownWhiteboard = document.getElementById('btnDropdownWhiteboard');
  const btnDropdownLaser = document.getElementById('btnDropdownLaser');
  const btnDropdownScreenshot = document.getElementById('btnDropdownScreenshot');
  const btnDropdownRecord = document.getElementById('btnDropdownRecord');
  const btnDropdownCam = document.getElementById('btnDropdownCam');
  const btnDropdownBlockInput = document.getElementById('btnDropdownBlockInput');
  const btnDropdownCurtain = document.getElementById('btnDropdownCurtain');
  const btnDropdownSnippets = document.getElementById('btnDropdownSnippets');

  const badgeWhiteboardActive = document.getElementById('badgeWhiteboardActive');
  const badgeLaserActive = document.getElementById('badgeLaserActive');
  const badgeRecordActive = document.getElementById('badgeRecordActive');
  const badgeCamActive = document.getElementById('badgeCamActive');
  const badgeBlockInputActive = document.getElementById('badgeBlockInputActive');
  const badgeCurtainActive = document.getElementById('badgeCurtainActive');
  const modalSendPassword = document.getElementById('modalSendPassword');
  const inputSecurePassword = document.getElementById('inputSecurePassword');
  const btnConfirmSendPassword = document.getElementById('btnConfirmSendPassword');
  const btnCancelSendPassword = document.getElementById('btnCancelSendPassword');
  const btnCloseSendPassword = document.getElementById('btnCloseSendPassword');
  const btnOpenPasswordModal = document.getElementById('btnOpenPasswordModal');
  const shelfChatTab = document.getElementById('shelfChatTab');
  const chatHistory = document.getElementById('chatHistory');
  const chatInputForm = document.getElementById('chatInputForm');
  const chatMessageInput = document.getElementById('chatMessageInput');

  // --- Landing View DOM ---
  const landingSection = document.getElementById('landingSection');
  const landingCanvas = document.getElementById('landingCanvas');
  const btnLandingStart = document.getElementById('btnLandingStart');
  const txtLandingStart = document.getElementById('txtLandingStart');
  const btnLandingQuickJump = document.getElementById('btnLandingQuickJump');
  const btnLandingDownloadJump = document.getElementById('btnLandingDownloadJump');
  const landingQuickConnectForm = document.getElementById('landingQuickConnectForm');
  const landingRoomInput = document.getElementById('landingRoomInput');
  const landingPinInput = document.getElementById('landingPinInput');
  const btnLandingDlExe = document.getElementById('btnLandingDlExe');
  const btnLandingDlBat = document.getElementById('btnLandingDlBat');
  const btnLandingCopyPs1 = document.getElementById('btnLandingCopyPs1');
  const btnNavLogin = document.getElementById('btnNavLogin');
  const brandLogo = document.querySelector('.brand-logo');

  // --- Application State ---
  let isInputBlocked = false;
  let authToken = localStorage.getItem('meikova_relay_token') || null;
  let currentUser = null;
  let authMode = 'login';
  let currentView = 'landing';

  let ws = null;
  let isConnected = false;
  let hasPromptedHeadlessDisplay = false;
  let currentRoom = null;
  let currentRoomId = null;
  let currentPin = '';
  let hostResolution = { width: 1920, height: 1080 };
  let isFitMode = true;

  // Remote Restart & Auto-Reconnect
  let isAwaitingRemoteRestart = false;
  let restartReconnectRoom = '';
  let restartReconnectPin = '';
  let restartReconnectRelay = '';
  let restartReconnectTimer = null;
  let restartAttemptCount = 0;

  // Resilient Session Auto-Reconnect State (3 progressive retries: 3s -> 6s -> 12s, then disconnect & purge session)
  let streamSessionEpoch = 0;
  let isAutoReconnecting = false;
  let isAwaitingReconnectLiveFrame = false;
  let isAwaitingInitialDisplaySync = false;
  let isAwaitingSyncedLiveFrame = false;
  let initialSyncUnlockTimer = null;
  let postReconnectGraceUntil = 0;

  // --- ZERO-KNOWLEDGE END-TO-END ENCRYPTION (ECDH P-256 + PIN-BOUND HKDF-SHA256 + AES-256-GCM) ---
  let pendingE2eeHandshake = null; // { keyPair, clientPubB64, clientSalt, clientSaltB64 }
  let activeE2eeSession = null;    // { keyH2C, keyC2H, hmacH2C, hmacC2H, sas, txSeq, rxBinHigh, rxBinSeen, rxJsonHigh, rxJsonSeen }
  let e2eeFinalizePromise = null;
  let e2eeTxChain = Promise.resolve();
  let e2eeRxChain = Promise.resolve();

  const E2EE_SENSITIVE_C2H_TYPES = new Set([
    'unlock_workstation', 'text_input', 'key_down', 'key_up', 'system_hotkey',
    'clipboard_sync', 'clipboard_image', 'terminal_input',
    'file_upload_start', 'file_upload_chunk', 'file_upload_end',
    'file_list', 'file_download', 'chat_message',
    'mouse_down', 'mouse_up', 'mouse_wheel', 'mouse_move',
    'set_host_config', 'open_remote_url'
  ]);

  function isWebCryptoE2eeSupported() {
    return Boolean(typeof window !== 'undefined' && window.crypto && window.crypto.subtle && typeof TextEncoder === 'function');
  }

  function bytesToBase64(u8) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    const bin = atob(String(b64 || ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function resetClientE2eeSession() {
    pendingE2eeHandshake = null;
    activeE2eeSession = null;
    e2eeFinalizePromise = null;
    e2eeTxChain = Promise.resolve();
    e2eeRxChain = Promise.resolve();
  }

  async function prepareClientE2eeHandshake() {
    if (!isWebCryptoE2eeSupported()) {
      pendingE2eeHandshake = null;
      return null;
    }
    try {
      const keyPair = await window.crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveBits']
      );
      const pubRaw = new Uint8Array(await window.crypto.subtle.exportKey('raw', keyPair.publicKey));
      const clientSalt = new Uint8Array(16);
      window.crypto.getRandomValues(clientSalt);
      const hs = {
        keyPair,
        clientPubB64: bytesToBase64(pubRaw),
        clientSalt,
        clientSaltB64: bytesToBase64(clientSalt)
      };
      pendingE2eeHandshake = hs;
      return hs;
    } catch (err) {
      console.warn('[E2EE] WebCrypto keygen unavailable:', err);
      pendingE2eeHandshake = null;
      return null;
    }
  }

  function buildE2eeNonce(dirPrefixBytes, seqNum) {
    const nonce = new Uint8Array(12);
    nonce.set(dirPrefixBytes, 0);
    const dv = new DataView(nonce.buffer);
    const hi = Math.floor(seqNum / 4294967296);
    const lo = seqNum >>> 0;
    dv.setUint32(4, hi, false);
    dv.setUint32(8, lo, false);
    return nonce;
  }

  function acceptReplaySeq(sess, kind, seq) {
    if (!Number.isSafeInteger(seq) || seq <= 0) return false;
    const highKey = kind === 'bin' ? 'rxBinHigh' : 'rxJsonHigh';
    const seenKey = kind === 'bin' ? 'rxBinSeen' : 'rxJsonSeen';
    const high = sess[highKey];
    const seen = sess[seenKey];
    if (seq > high) {
      sess[highKey] = seq;
      seen.add(seq);
      if (seen.size > 128) {
        const cutoff = seq - 64;
        for (const s of seen) {
          if (s <= cutoff) seen.delete(s);
        }
      }
      return true;
    }
    if (high - seq >= 64 || seen.has(seq)) return false;
    seen.add(seq);
    return true;
  }

  function extractSdpFingerprint(sdp) {
    if (!sdp) return '';
    const m = String(sdp).match(/^a=fingerprint:(\S+\s+\S+)/im);
    return m ? m[1].trim().toLowerCase() : '';
  }

  async function signE2eeSdpFingerprint(sdp, direction = 'c2h') {
    const sess = activeE2eeSession;
    if (!sess || !isWebCryptoE2eeSupported()) return '';
    const fp = extractSdpFingerprint(sdp);
    if (!fp) return '';
    const hmacKey = direction === 'h2c' ? sess.hmacH2C : sess.hmacC2H;
    const sig = new Uint8Array(
      await window.crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(`meikova-webrtc-fp-v1:${fp}`))
    );
    return Array.from(sig, b => b.toString(16).padStart(2, '0')).join('');
  }

  async function verifyE2eeSdpFingerprint(sdp, tagHex, direction = 'h2c') {
    if (!tagHex || typeof tagHex !== 'string') return false;
    const expected = await signE2eeSdpFingerprint(sdp, direction);
    if (!expected || expected.length !== tagHex.trim().length) return false;
    const a = expected;
    const b = tagHex.trim().toLowerCase();
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= (a.charCodeAt(i) ^ b.charCodeAt(i));
    return diff === 0;
  }

  async function finalizeClientE2eeSession(e2eeInfo, roomId, pin) {
    const hs = pendingE2eeHandshake;
    if (!hs || !e2eeInfo || !e2eeInfo.host_pub || !e2eeInfo.host_salt || !isWebCryptoE2eeSupported()) {
      activeE2eeSession = null;
      return null;
    }
    try {
      const hostPubRaw = base64ToBytes(e2eeInfo.host_pub);
      const hostSalt = base64ToBytes(e2eeInfo.host_salt);
      const hostPubKey = await window.crypto.subtle.importKey(
        'raw',
        hostPubRaw,
        { name: 'ECDH', namedCurve: 'P-256' },
        false,
        []
      );
      const sharedBits = new Uint8Array(
        await window.crypto.subtle.deriveBits({ name: 'ECDH', public: hostPubKey }, hs.keyPair.privateKey, 256)
      );
      const enc = new TextEncoder();
      const pinDigest = new Uint8Array(
        await window.crypto.subtle.digest('SHA-256', enc.encode(`meikova-e2ee-pin-v1:${roomId || ''}:${pin || ''}`))
      );
      const ikm = new Uint8Array(sharedBits.length + pinDigest.length);
      ikm.set(sharedBits, 0);
      ikm.set(pinDigest, sharedBits.length);

      const combinedSalt = new Uint8Array(hostSalt.length + hs.clientSalt.length);
      combinedSalt.set(hostSalt, 0);
      combinedSalt.set(hs.clientSalt, hostSalt.length);

      const hkdfKey = await window.crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
      const deriveRaw = async (infoStr, byteLen) => new Uint8Array(
        await window.crypto.subtle.deriveBits(
          { name: 'HKDF', hash: 'SHA-256', salt: combinedSalt, info: enc.encode(infoStr) },
          hkdfKey,
          byteLen * 8
        )
      );
      const [h2cRaw, c2hRaw, sasRaw] = await Promise.all([
        deriveRaw('meikova-e2ee-v1-h2c', 32),
        deriveRaw('meikova-e2ee-v1-c2h', 32),
        deriveRaw('meikova-e2ee-v1-sas', 4),
      ]);
      const sasHex = Array.from(sasRaw, b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
      const sasCode = `${sasHex.slice(0, 4)}-${sasHex.slice(4, 8)}`;
      if (e2eeInfo.sas && String(e2eeInfo.sas).toUpperCase() !== sasCode) {
        console.error('[SECURITY][E2EE] SAS mismatch! Possible MITM or PIN mismatch:', sasCode, '!=', e2eeInfo.sas);
        activeE2eeSession = null;
        return null;
      }
      const [keyH2C, keyC2H, hmacH2C, hmacC2H] = await Promise.all([
        window.crypto.subtle.importKey('raw', h2cRaw, { name: 'AES-GCM' }, false, ['decrypt']),
        window.crypto.subtle.importKey('raw', c2hRaw, { name: 'AES-GCM' }, false, ['encrypt']),
        window.crypto.subtle.importKey('raw', h2cRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']),
        window.crypto.subtle.importKey('raw', c2hRaw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']),
      ]);
      activeE2eeSession = {
        keyH2C,
        keyC2H,
        hmacH2C,
        hmacC2H,
        sas: sasCode,
        txSeq: 0,
        rxBinHigh: 0,
        rxBinSeen: new Set(),
        rxJsonHigh: 0,
        rxJsonSeen: new Set(),
        dirH2C: new Uint8Array([0x48, 0x32, 0x43, 0x00]),
        dirC2H: new Uint8Array([0x43, 0x32, 0x48, 0x00]),
      };
      pendingE2eeHandshake = null;
      return activeE2eeSession;
    } catch (err) {
      console.warn('[E2EE] Session key derivation failed:', err);
      activeE2eeSession = null;
      return null;
    }
  }

  async function decryptHostBinaryMke1(arrayBuf) {
    if (!activeE2eeSession && e2eeFinalizePromise) {
      try { await e2eeFinalizePromise; } catch (_) {}
    }
    const sess = activeE2eeSession;
    if (!sess || !(arrayBuf instanceof ArrayBuffer) || arrayBuf.byteLength < 32) return null;
    const dv = new DataView(arrayBuf);
    if (dv.getUint8(0) !== 0x4D || dv.getUint8(1) !== 0x4B || dv.getUint8(2) !== 0x45 || dv.getUint8(3) !== 0x31) {
      return null;
    }
    const ver = dv.getUint16(6, false);
    if (ver !== 1) return null;
    const seq = dv.getUint32(8, false) * 4294967296 + dv.getUint32(12, false);
    const header = new Uint8Array(arrayBuf, 0, 16);
    const ct = new Uint8Array(arrayBuf, 16);
    const nonce = buildE2eeNonce(sess.dirH2C, seq);
    try {
      const pt = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: header },
        sess.keyH2C,
        ct
      );
      if (!acceptReplaySeq(sess, 'bin', seq)) return null;
      return pt;
    } catch (err) {
      console.warn('[E2EE] Dropped tampered/invalid MKE1 binary packet:', err && err.name ? err.name : err);
      return null;
    }
  }

  async function encryptClientBinaryMke1(plainBuf, flags = 0x08) {
    const sess = activeE2eeSession;
    if (!sess) return null;
    const seq = ++sess.txSeq;
    const header = new Uint8Array(16);
    const dv = new DataView(header.buffer);
    header[0] = 0x4D; header[1] = 0x4B; header[2] = 0x45; header[3] = 0x31; // MKE1
    dv.setUint16(4, flags & 0xFFFF, false);
    dv.setUint16(6, 1, false);
    dv.setUint32(8, Math.floor(seq / 4294967296), false);
    dv.setUint32(12, seq >>> 0, false);
    const nonce = buildE2eeNonce(sess.dirC2H, seq);
    const ct = new Uint8Array(
      await window.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: header },
        sess.keyC2H,
        plainBuf
      )
    );
    const out = new Uint8Array(16 + ct.length);
    out.set(header, 0);
    out.set(ct, 16);
    return out.buffer;
  }

  async function encryptClientJsonE2ee(obj) {
    const sess = activeE2eeSession;
    if (!sess) return null;
    const seq = ++sess.txSeq;
    const enc = new TextEncoder();
    const nonce = buildE2eeNonce(sess.dirC2H, seq);
    const aad = enc.encode(`meikova-e2ee-json-v1:${seq}`);
    const plainBytes = enc.encode(JSON.stringify(obj));
    const ct = new Uint8Array(
      await window.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: aad },
        sess.keyC2H,
        plainBytes
      )
    );
    return JSON.stringify({ type: 'e2ee_msg', seq, ct: bytesToBase64(ct) });
  }

  async function decryptHostJsonE2ee(envelope) {
    if (!activeE2eeSession && e2eeFinalizePromise) {
      try { await e2eeFinalizePromise; } catch (_) {}
    }
    const sess = activeE2eeSession;
    if (!sess || !envelope || typeof envelope.ct !== 'string') return null;
    const seq = Number(envelope.seq || 0);
    if (!Number.isSafeInteger(seq) || seq <= 0) return null;
    const enc = new TextEncoder();
    const nonce = buildE2eeNonce(sess.dirH2C, seq);
    const aad = enc.encode(`meikova-e2ee-json-v1:${seq}`);
    try {
      const pt = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: aad },
        sess.keyH2C,
        base64ToBytes(envelope.ct)
      );
      if (!acceptReplaySeq(sess, 'json', seq)) return null;
      return JSON.parse(new TextDecoder().decode(pt));
    } catch (err) {
      console.warn('[E2EE] Dropped tampered/invalid e2ee_msg:', err && err.name ? err.name : err);
      return null;
    }
  }

  // --- PER-(USER, DEVICE) REMEMBERED REMOTE SETTINGS ---
  let activeHostMachineId = '';
  let activePairSettings = {};
  let activePairSettingsLoadedForKey = '';
  let savedPairFitMode = null;
  let isApplyingSavedPairSettings = false;
  let pairSettingsSaveTimer = null;

  function getActiveUserScopeId() {
    if (currentUser && currentUser.id) return String(currentUser.id).trim();
    if (currentUser && currentUser.username) return String(currentUser.username).trim().toLowerCase();
    return 'guest';
  }

  function getCanonicalDeviceKey(roomId, machineId) {
    const cleanM = (machineId && String(machineId).trim() && String(machineId).trim() !== 'unknown')
      ? String(machineId).trim()
      : '';
    const cleanR = roomId ? String(roomId).trim() : '';
    return cleanM || cleanR;
  }

  function readLocalPairSettings(roomId, machineId) {
    const uid = getActiveUserScopeId();
    const keys = [];
    const cleanM = (machineId && String(machineId).trim() && String(machineId).trim() !== 'unknown') ? String(machineId).trim() : '';
    const cleanR = roomId ? String(roomId).trim() : '';
    if (cleanM) keys.push(`meikova_pair_cfg::${uid}::${cleanM}`);
    if (cleanR) keys.push(`meikova_pair_cfg::${uid}::${cleanR}`);
    for (const k of keys) {
      try {
        const raw = localStorage.getItem(k);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
            return parsed;
          }
        }
      } catch (_) {}
    }
    return null;
  }

  function writeLocalPairSettings(roomId, machineId, settingsObj) {
    const uid = getActiveUserScopeId();
    const devKey = getCanonicalDeviceKey(roomId, machineId);
    if (!devKey || !settingsObj || typeof settingsObj !== 'object') return;
    try {
      localStorage.setItem(`meikova_pair_cfg::${uid}::${devKey}`, JSON.stringify(settingsObj));
      const cleanR = roomId ? String(roomId).trim() : '';
      if (cleanR && cleanR !== devKey) {
        localStorage.setItem(`meikova_pair_cfg::${uid}::${cleanR}`, JSON.stringify(settingsObj));
      }
    } catch (_) {}
  }

  async function fetchPairSettingsForDevice(roomId, machineId) {
    const localSaved = readLocalPairSettings(roomId, machineId);
    let remoteSaved = null;
    if (authToken && (roomId || machineId)) {
      try {
        const qs = new URLSearchParams();
        if (roomId) qs.set('roomId', roomId);
        if (machineId && machineId !== 'unknown') qs.set('machineId', machineId);
        const resp = await fetch(`/api/user/device-settings?${qs.toString()}`, {
          headers: { 'Authorization': `Bearer ${authToken}` },
          credentials: 'same-origin'
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data && data.success && data.found && data.settings && Object.keys(data.settings).length > 0) {
            remoteSaved = data.settings;
          }
        }
      } catch (_) {}
    }
    const merged = remoteSaved ? { ...(localSaved || {}), ...remoteSaved } : (localSaved || null);
    if (merged && Object.keys(merged).length > 0) {
      writeLocalPairSettings(roomId, machineId, merged);
      return { found: true, settings: merged };
    }
    return { found: false, settings: {} };
  }

  function saveActivePairSettingsPatch(patch) {
    if (isApplyingSavedPairSettings || !patch || typeof patch !== 'object') return;
    const roomId = currentRoom || currentRoomId || lastSessionRoom || '';
    const machineId = activeHostMachineId || '';
    if (!roomId && !machineId) return;
    activePairSettings = { ...activePairSettings, ...patch };
    writeLocalPairSettings(roomId, machineId, activePairSettings);
    if (!authToken) return;
    if (pairSettingsSaveTimer) clearTimeout(pairSettingsSaveTimer);
    const snapshot = { ...activePairSettings };
    const snapRoom = roomId;
    const snapMachine = machineId;
    pairSettingsSaveTimer = setTimeout(() => {
      pairSettingsSaveTimer = null;
      if (!authToken) return;
      fetch('/api/user/device-settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${authToken}`
        },
        credentials: 'same-origin',
        body: JSON.stringify({
          roomId: snapRoom || undefined,
          machineId: (snapMachine && snapMachine !== 'unknown') ? snapMachine : undefined,
          settings: snapshot
        })
      }).catch(() => {});
    }, 350);
  }

  function resetPerDeviceSessionState() {
    if (pairSettingsSaveTimer) {
      clearTimeout(pairSettingsSaveTimer);
      pairSettingsSaveTimer = null;
    }
    activeHostMachineId = '';
    activePairSettings = {};
    activePairSettingsLoadedForKey = '';
    savedPairFitMode = null;
    hasUserManuallySelectedQuality = false;
    hasExplicitFpsOverride = false;
    userSelectedResolutionLabel = '';
    isNativeResolutionSelected = false;
  }

  function clearInitialSyncUnlockTimer() {
    if (initialSyncUnlockTimer) {
      clearTimeout(initialSyncUnlockTimer);
      initialSyncUnlockTimer = null;
    }
  }

  function isRemoteInputReady() {
    return Boolean(
      isConnected &&
      !isAutoReconnecting &&
      !isAwaitingReconnectLiveFrame &&
      !isAwaitingInitialDisplaySync &&
      !isAwaitingSyncedLiveFrame &&
      remoteOverlaysHiddenAfterFrame
    );
  }
  let autoReconnectTimer = null;
  let autoReconnectCountdownTimer = null;
  let autoReconnectHandshakeTimer = null;
  let autoReconnectAttempts = 0;
  const AUTO_RECONNECT_DELAYS_MS = [3000, 6000, 12000];
  const MAX_AUTO_RECONNECT_ATTEMPTS = AUTO_RECONNECT_DELAYS_MS.length;
  const RECONNECT_HANDSHAKE_TIMEOUT_MS = 5500;
  const HOST_STALL_PROBE_MS = 3500;
  const HOST_STALL_TIMEOUT_MS = 6500;
  let lastHostActivityTime = 0;
  let lastHostStallProbeTime = 0;
  let lastObservedRtpVideoFrames = 0;
  let hostLivenessWatchdogId = null;
  let lastSessionRelay = '';
  let lastSessionRoom = '';
  let lastSessionPin = '';
  let isUserInitiatedDisconnect = false;

  let lastTabVisibleTs = performance.now();
  let pingInitTimerId = null;

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      lastTabVisibleTs = performance.now();
      if (isConnected) {
        // Grace period after returning from a background tab so browser throttling does not trigger false stall
        lastHostActivityTime = lastTabVisibleTs;
        lastHostStallProbeTime = 0;
      }
    }
  });

  // Zoom & Pan
  let scale = 1.0;
  let panX = 0;
  let panY = 0;
  let touchStartDist = 0;
  let touchStartScale = 1.0;

  // Telemetry Metrics
  let frameCount = 0;
  let lastFpsUpdate = performance.now();
  let lastPingSend = 0;
  let pingIntervalId = null;

  // Inactivity Dimming
  let idleTimer = null;

  // Laser Pointer State
  let isLaserActive = false;
  let laserPos = { x: -100, y: -100 };
  let laserAnimId = null;

  // Recording & Face Cam State
  let mediaRecorder = null;
  let recordedChunks = [];
  let isRecording = false;
  let isWebcamActive = false;
  let webcamStream = null;
  let recAnimId = null;

  // Process Manager State
  let currentProcessList = [];

  // File Manager State
  let remoteCurrentPath = '';
  let activeDownloads = {};

  // Audit State
  let auditPage = 0;
  const auditLimit = 25;
  let auditTotal = 0;

  // Privacy Curtain State
  let isCurtainActive = false;

  // Live Whiteboard State
  let isWhiteboardActive = false;
  let wbCurrentTool = 'pen'; // 'pen' | 'highlighter' | 'arrow' | 'eraser'
  let wbCurrentColor = '#06B6D4';
  let wbLaserFade = false;
  let wbDrawing = false;
  let wbStartPos = { x: 0, y: 0 };
  let wbLastPos = { x: 0, y: 0 };
  let wbStrokes = [];
  let wbAnimFrameId = null;

  let auditSearchDebounce = null;

  // Key code mapping
  const JS_TO_VK = {
    Backspace: 0x08, Tab: 0x09, Clear: 0x0C, Enter: 0x0D, NumpadEnter: 0x0D,
    ShiftLeft: 0x10, ShiftRight: 0x10, ControlLeft: 0x11, ControlRight: 0x11,
    AltLeft: 0x12, AltRight: 0x12, Pause: 0x13, CapsLock: 0x14, Escape: 0x1B,
    Space: 0x20, PageUp: 0x21, PageDown: 0x22, End: 0x23, Home: 0x24,
    ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
    PrintScreen: 0x2C, Insert: 0x2D, Delete: 0x2E,
    MetaLeft: 0x5B, MetaRight: 0x5C, ContextMenu: 0x5D,
    Digit0: 0x30, Digit1: 0x31, Digit2: 0x32, Digit3: 0x33, Digit4: 0x34,
    Digit5: 0x35, Digit6: 0x36, Digit7: 0x37, Digit8: 0x38, Digit9: 0x39,
    KeyA: 0x41, KeyB: 0x42, KeyC: 0x43, KeyD: 0x44, KeyE: 0x45, KeyF: 0x46,
    KeyG: 0x47, KeyH: 0x48, KeyI: 0x49, KeyJ: 0x4A, KeyK: 0x4B, KeyL: 0x4C,
    KeyM: 0x4D, KeyN: 0x4E, KeyO: 0x4F, KeyP: 0x50, KeyQ: 0x51, KeyR: 0x52,
    KeyS: 0x53, KeyT: 0x54, KeyU: 0x55, KeyV: 0x56, KeyW: 0x57, KeyX: 0x58,
    KeyY: 0x59, KeyZ: 0x5A,
    F1: 0x70, F2: 0x71, F3: 0x72, F4: 0x73, F5: 0x74, F6: 0x75,
    F7: 0x76, F8: 0x77, F9: 0x78, F10: 0x79, F11: 0x7A, F12: 0x7B,
    Backquote: 0xC0, Minus: 0xBD, Equal: 0xBB,
    BracketLeft: 0xDB, BracketRight: 0xDD, Backslash: 0xDC,
    Semicolon: 0xBA, Quote: 0xDE,
    Comma: 0xBC, Period: 0xBE, Slash: 0xBF,
    NumLock: 0x90, ScrollLock: 0x91,
    Numpad0: 0x60, Numpad1: 0x61, Numpad2: 0x62, Numpad3: 0x63, Numpad4: 0x64,
    Numpad5: 0x65, Numpad6: 0x66, Numpad7: 0x67, Numpad8: 0x68, Numpad9: 0x69,
    NumpadMultiply: 0x6A, NumpadAdd: 0x6B, NumpadSubtract: 0x6D, NumpadDecimal: 0x6E, NumpadDivide: 0x6F
  };

  const EXTENDED_KEY_CODES = new Set([
    'ControlRight', 'AltRight', 'NumpadEnter', 'NumpadDivide',
    'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown',
    'Insert', 'Delete', 'Home', 'End', 'PageUp', 'PageDown',
    'MetaLeft', 'MetaRight', 'ContextMenu', 'PrintScreen', 'NumLock'
  ]);

  // Default server URLs
  const isDesktopLocal = window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
  let defaultWsUrl;
  if (isDesktopLocal && window.location.port !== '8080') {
    defaultWsUrl = 'ws://localhost:8080';
  } else {
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    defaultWsUrl = `${wsProto}//${window.location.host}`;
  }
  const savedWsRelay = localStorage.getItem('meikova_relay_custom_url');
  qcRelayUrl.value = savedWsRelay || defaultWsUrl;
  qcRelayUrl.addEventListener('change', () => {
    if (qcRelayUrl.value.trim()) {
      localStorage.setItem('meikova_relay_custom_url', qcRelayUrl.value.trim());
    }
  });

  // --- SLIDING SEGMENTED INDICATOR ENGINE (MEIKOVA LOOP PATTERN) ---
  function placeIndicator(seg) {
    if (!seg) return;
    let ind = seg.querySelector('.seg__ind');
    if (!ind) {
      ind = document.createElement('span');
      ind.className = 'seg__ind';
      ind.setAttribute('aria-hidden', 'true');
      seg.prepend(ind);
    }
    const onBtn = seg.querySelector('button.on, button.is-active, button.active');
    // On portrait mobile (height >= 520 & width < 768), mainNav is fixed at bottom without sliding pill
    if (window.innerWidth < 768 && window.innerHeight >= 520 && seg.id === 'mainNav') {
      ind.style.opacity = '0';
      ind.style.setProperty('--ind-w', '0px');
      return;
    }
    if (!onBtn || onBtn.offsetWidth === 0) {
      if (onBtn && seg.offsetParent !== null) {
        requestAnimationFrame(() => placeIndicator(seg));
      } else {
        ind.style.setProperty('--ind-w', '0px');
        ind.style.opacity = '0';
      }
      return;
    }
    ind.style.opacity = '1';
    ind.style.setProperty('--ind-x', `${onBtn.offsetLeft}px`);
    ind.style.setProperty('--ind-w', `${onBtn.offsetWidth}px`);
  }

  function placeAllIndicators() {
    document.querySelectorAll('.seg, .platform-tabs').forEach(placeIndicator);
  }

  window.placeIndicator = placeIndicator;
  window.placeAllIndicators = placeAllIndicators;

  window.addEventListener('resize', placeAllIndicators);
  if (document.fonts) document.fonts.ready.then(placeAllIndicators);
  setTimeout(placeAllIndicators, 60);

  // Global delegated click listener for all segmented navigation buttons
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg button, .platform-tabs button');
    if (!btn) return;
    const seg = btn.closest('.seg, .platform-tabs');
    if (!seg) return;
    requestAnimationFrame(() => placeIndicator(seg));
    setTimeout(() => placeIndicator(seg), 50);
  }, true);

  // Auto-recalculate indicators when modals or dynamic sections open
  if (typeof MutationObserver !== 'undefined') {
    const segVisibilityObserver = new MutationObserver((mutations) => {
      let needsUpdate = false;
      for (const m of mutations) {
        if (m.type === 'attributes' && m.attributeName === 'class') {
          const el = m.target;
          if (el.classList.contains('modal-overlay') || el.classList.contains('section-view') || el.classList.contains('host-pane')) {
            if (!el.classList.contains('hidden')) needsUpdate = true;
          }
        }
      }
      if (needsUpdate) {
        requestAnimationFrame(placeAllIndicators);
        setTimeout(placeAllIndicators, 60);
      }
    });
    segVisibilityObserver.observe(document.body, { attributes: true, subtree: true, attributeFilter: ['class'] });
  }

  // Persistent Client Machine GUID for Hardware-Level Loopback & Multi-Client Session Isolation
  let myMachineId = localStorage.getItem('meikova_relay_client_machine_id');
  if (!myMachineId) {
    myMachineId = 'client_' + (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).substring(2, 11));
    localStorage.setItem('meikova_relay_client_machine_id', myMachineId);
  }

  // --- REST API CALLS ---
  async function apiFetch(endpoint, method = 'GET', body = null) {
    const headers = { 'Content-Type': 'application/json', 'X-Machine-Id': myMachineId };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const opts = { method, headers };
    if (body) opts.body = JSON.stringify(body);
    const res = await fetch(endpoint, opts);
    return res.json();
  }

  // --- URL ROUTING & PATH / QUERY STATE ENGINE ---
  function getRouteStateFromUrl() {
    const rawPath = window.location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
    const searchParams = new URLSearchParams(window.location.search);
    let hash = window.location.hash.replace(/^#\/?/, '');
    if (hash.includes('?')) hash = hash.split('?')[1];
    const hashParams = new URLSearchParams(hash);

    const getParam = (key) => searchParams.get(key) || hashParams.get(key) || '';

    const roomParam = getParam('room');
    const pinParam = getParam('pin');
    const directParam = getParam('direct');
    const isDirect = directParam === '1' || directParam === 'true';
    const browsePath = getParam('path');
    const langParam = getParam('lang');

    let view = 'landing';
    if (rawPath === 'auth' || rawPath === 'login') view = 'auth';
    else if (rawPath === 'remote') view = 'remote';
    else if (rawPath === 'files') view = 'files';
    else if (rawPath === 'terminal') view = 'terminal';
    else if (rawPath === 'tasks') view = 'tasks';
    else if (rawPath === 'audit' || rawPath === 'audit-logs') view = 'audit';
    else if (rawPath === 'dashboard') view = 'dashboard';
    else if (rawPath === 'home' || rawPath === 'landing' || rawPath === '') {
      if (roomParam && (isDirect || rawPath === 'remote')) {
        view = 'remote';
      } else if (roomParam && !rawPath) {
        // Direct remote link via /?room=...
        view = isDirect ? 'remote' : 'landing';
      } else {
        view = 'landing';
      }
    }

    if (langParam && window.MeikovaI18n) {
      window.MeikovaI18n.setLang(langParam, false);
    }

    if (pinParam && window.history && window.history.replaceState) {
      try {
        if (roomParam) sessionStorage.setItem('meikova_relay_pin_' + roomParam, pinParam);
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('pin');
        cleanUrl.hash = '';
        window.history.replaceState(window.history.state, '', cleanUrl.pathname + cleanUrl.search);
      } catch (_) {}
    }

    return {
      view,
      room: roomParam,
      pin: pinParam,
      direct: isDirect,
      browsePath: browsePath,
      lang: langParam
    };
  }

  function syncUrlWithState(replace = false) {
    let path = '/' + currentView;
    if (currentView === 'landing') path = '/';
    if (currentView === 'dashboard') path = '/dashboard';
    if (currentView === 'auth') path = '/auth';

    const params = new URLSearchParams();
    if (currentRoom && ['remote', 'files', 'terminal', 'tasks'].includes(currentView)) {
      params.set('room', currentRoom);
      if (currentPin) {
        params.set('pin', currentPin);
      }
      if (currentView === 'files' && remoteCurrentPath) {
        params.set('path', remoteCurrentPath);
      }
    }

    if (window.MeikovaI18n && window.MeikovaI18n.getLang() !== window.MeikovaI18n.DEFAULT_LANG) {
      params.set('lang', window.MeikovaI18n.getLang());
    }

    const qs = params.toString() ? '?' + params.toString() : '';
    const targetUrl = path + qs;
    const currentUrl = window.location.pathname + window.location.search;

    if (currentUrl !== targetUrl) {
      if (replace) {
        history.replaceState({ view: currentView, room: currentRoom, path: remoteCurrentPath }, '', targetUrl);
      } else {
        history.pushState({ view: currentView, room: currentRoom, path: remoteCurrentPath }, '', targetUrl);
      }
    }
  }

  window.addEventListener('meikova-lang-changed', () => {
    syncUrlWithState(true);
    updateRoStatus();
    if (typeof releaseAllHeldRemoteInputs === 'function') releaseAllHeldRemoteInputs(false);
    syncRemoteStageOverlays();
    updateTerminalStatusBadge();
    syncFpsLimitUI(currentFpsLimit);
    if (hostMonitors && hostMonitors.length > 0) {
      const curMonId = parseInt(monitorSelector?.value || '0', 10) || 0;
      populateMonitors(hostMonitors, curMonId);
    } else {
      updateMonitorMenuUI(0);
    }
    if (typeof updateStreamModeUI === 'function') updateStreamModeUI(currentStreamMode || 'adaptive_vfr');
    if (typeof updateColorFilterUI === 'function') updateColorFilterUI(currentColorFilter || 'normal');
    if (typeof updateRelayModalData === 'function') updateRelayModalData();
    if (typeof updateQualityMenuUI === 'function' && qualitySelector) updateQualityMenuUI(qualitySelector.value || 'balanced');
    requestAnimationFrame(placeAllIndicators);
    if (currentView === 'dashboard') {
      renderDeviceGrid(currentDeviceList);
    }
    if (currentView === 'tasks' && currentProcessList && currentProcessList.length > 0) {
      renderProcessTable();
    }
    if (currentView === 'files' && currentExplorerItems) {
      renderFullFileExplorer({
        items: currentExplorerItems,
        drives: currentExplorerDrives,
        current_path: remoteCurrentPath,
        parent_path: remoteParentPath
      });
    }
    if (currentView === 'audit' && typeof loadAuditLogs === 'function') {
      loadAuditLogs();
    }
    if (fileEditorModal && !fileEditorModal.classList.contains('hidden')) {
      updateEditorStats();
    }
  });

  window.addEventListener('popstate', () => {
    const route = getRouteStateFromUrl();
    if (route.view !== 'auth' && route.view !== 'landing' && (!authToken || !currentUser)) {
      switchView('landing', false);
      return;
    }
    if (route.room && route.room !== currentRoom) {
      currentRoom = route.room;
      currentPin = route.pin || sessionStorage.getItem('meikova_relay_pin_' + route.room) || '';
      remoteCurrentPath = route.browsePath || '';
      switchView(route.view, false);
      startRemoteSession(defaultWsUrl, route.room, currentPin);
      return;
    }
    if (route.browsePath && route.browsePath !== remoteCurrentPath) {
      remoteCurrentPath = route.browsePath;
    }
    switchView(route.view || 'landing', false);
  });

  // --- INITIALIZATION ---
  function initDesktopIntegration() {
    function setupControls() {
      const isDesktop = typeof window !== 'undefined' && Boolean(window.pywebview && window.pywebview.api);
      if (!isDesktop) return;

      document.body.classList.add('is-desktop-app');
      const winControls = document.getElementById('desktopWinControls');
      if (winControls) {
        winControls.style.display = 'inline-flex';
      }

      const topbar = document.querySelector('.topbar');
      if (topbar && !topbar.dataset.dragBound) {
        topbar.dataset.dragBound = 'true';
        topbar.addEventListener('mousedown', (e) => {
          if (e.target.closest('button, a, input, select, textarea, .seg, .user-badge, .wc-btn')) {
            return;
          }
          if (e.button === 0 && window.pywebview?.api?.start_drag) {
            window.pywebview.api.start_drag();
          }
        });

        topbar.addEventListener('dblclick', (e) => {
          if (e.target.closest('button, a, input, select, textarea, .seg, .user-badge, .wc-btn')) {
            return;
          }
          toggleDesktopMaximize();
        });
      }

      const btnMin = document.getElementById('btnWinMin');
      const btnMax = document.getElementById('btnWinMax');
      const btnClose = document.getElementById('btnWinClose');

      if (btnMin && !btnMin.dataset.bound) {
        btnMin.dataset.bound = 'true';
        btnMin.addEventListener('click', () => {
          window.pywebview?.api?.minimize_window?.();
        });
      }

      async function toggleDesktopMaximize() {
        try {
          if (window.pywebview?.api?.toggle_maximize) {
            const isMax = await window.pywebview.api.toggle_maximize();
            updateMaximizeIcon(isMax);
          }
        } catch (e) {
          console.debug('toggle_maximize err', e);
        }
      }

      function updateMaximizeIcon(isMax) {
        if (!btnMax) return;
        const iconMax = btnMax.querySelector('.icon-max');
        const iconRestore = btnMax.querySelector('.icon-restore');
        if (iconMax && iconRestore) {
          iconMax.style.display = isMax ? 'none' : 'block';
          iconRestore.style.display = isMax ? 'block' : 'none';
        }
      }

      if (btnMax && !btnMax.dataset.bound) {
        btnMax.dataset.bound = 'true';
        btnMax.addEventListener('click', toggleDesktopMaximize);
      }

      if (btnClose && !btnClose.dataset.bound) {
        btnClose.dataset.bound = 'true';
        btnClose.addEventListener('click', () => {
          window.pywebview?.api?.close_window?.();
        });
      }
    }

    if (window.pywebview && window.pywebview.api) {
      setupControls();
    } else {
      window.addEventListener('pywebviewready', setupControls);
    }
  }

  async function initApp() {
    try { updateRelayModalData(); } catch (_) {}
    initDesktopIntegration();
    applyDeckMode(currentDeckMode);
    const route = getRouteStateFromUrl();

    // 0. Check active session in sessionStorage for seamless page-reload reconnect (Requirement 7)
    let savedActiveSession = null;
    try {
      const rawSess = sessionStorage.getItem('meikova_active_remote_session');
      if (rawSess) {
        const parsed = JSON.parse(rawSess);
        if (parsed && parsed.room && (Date.now() - (parsed.savedAt || 0) < 2 * 3600 * 1000)) {
          savedActiveSession = parsed;
        } else {
          sessionStorage.removeItem('meikova_active_remote_session');
        }
      }
    } catch (_) {}

    if (!route.room && savedActiveSession && ['remote', 'files', 'terminal', 'tasks'].includes(route.view)) {
      route.room = savedActiveSession.room;
      route.pin = savedActiveSession.pin || '';
      route.relayUrl = savedActiveSession.relayUrl || defaultWsUrl;
      route.direct = true;
      route.isReloadReconnect = true;
    } else if (route.room && savedActiveSession && savedActiveSession.room === route.room) {
      route.pin = route.pin || savedActiveSession.pin || '';
      route.relayUrl = savedActiveSession.relayUrl || defaultWsUrl;
      route.direct = true;
      route.isReloadReconnect = true;
    } else if (route.room && ['remote', 'files', 'terminal', 'tasks'].includes(route.view)) {
      route.direct = true;
      route.isReloadReconnect = Boolean(savedActiveSession);
    }

    // 1. Synchronously resolve target view based on URL route and cached token
    let targetView = 'landing';
    const isExplicitDirectConnect = Boolean(route.room && (route.direct || ['remote', 'files', 'terminal', 'tasks'].includes(route.view)));
    if (isExplicitDirectConnect) {
      targetView = route.view || 'remote';
    } else if (authToken) {
      if (route.view === 'auth') {
        targetView = 'dashboard';
      } else if (route.view === 'landing') {
        targetView = 'landing';
      } else {
        targetView = (route.view && ['dashboard', 'remote', 'files', 'terminal', 'tasks', 'audit'].includes(route.view)) ? route.view : 'dashboard';
      }
    } else {
      if (route.view === 'auth') {
        targetView = 'auth';
      } else {
        targetView = route.view || 'landing';
      }
    }

    // Restore deep link state synchronously ONLY if explicit direct connection
    if (isExplicitDirectConnect) {
      currentRoom = route.room;
      const savedPin = route.pin || sessionStorage.getItem('meikova_relay_pin_' + route.room) || '';
      currentPin = savedPin;
      if (savedPin) {
        sessionStorage.setItem('meikova_relay_pin_' + route.room, savedPin);
      }
      if (route.browsePath) {
        remoteCurrentPath = route.browsePath;
      }
    }

    // Immediately paint target view with ZERO delay or flash
    switchView(targetView, false);

    // 2. Asynchronously verify session token
    if (authToken) {
      try {
        const data = await apiFetch('/api/auth/me');
        if (data.success && data.user) {
          currentUser = data.user;
          renderUserBadge();

          // If auth view was deep linked, update URL to dashboard
          if (route.view === 'auth') {
            syncUrlWithState(true);
            return;
          }

          // If room was explicitly direct connected via ?direct=1, start session
          if (isExplicitDirectConnect && ['remote', 'files', 'terminal', 'tasks'].includes(targetView)) {
            const savedPin = currentPin || route.pin || sessionStorage.getItem('meikova_relay_pin_' + route.room) || '';
            startRemoteSession(route.relayUrl || defaultWsUrl, route.room, savedPin, Boolean(route.isReloadReconnect));
            return;
          }

          return;
        } else {
          // Token expired or invalid
          authToken = null;
          currentUser = null;
          localStorage.removeItem('meikova_relay_token');
          renderUserBadge();
          if (targetView !== 'landing' && targetView !== 'auth' && !isExplicitDirectConnect) {
            switchView('landing', true);
            showToast(t('toast.session_expired'), 'info');
          }
        }
      } catch (err) {
        console.warn('Auth check error:', err);
      }
    }

    // 3. Direct or Unauthenticated connect with room ID (ONLY if explicit direct=1)
    if (isExplicitDirectConnect && ['remote', 'files', 'terminal', 'tasks'].includes(targetView)) {
      const savedPin = currentPin || route.pin || sessionStorage.getItem('meikova_relay_pin_' + route.room) || '';
      startRemoteSession(route.relayUrl || defaultWsUrl, route.room, savedPin, Boolean(route.isReloadReconnect));
      return;
    }

    // 4. Unauthenticated pending deep link
    if (route.view !== 'landing' && route.room) {
      sessionStorage.setItem('meikova_relay_pending_route', window.location.pathname + window.location.search);
    }
  }

  function handleAuthSuccess(res) {
    authToken = res.token;
    localStorage.setItem('meikova_relay_token', authToken);
    if (window.meikovaSync) window.meikovaSync.setAuthToken(authToken);
    currentUser = res.user;
    lastGlobalActivity = Date.now();
    lastTokenRefreshTime = Date.now();
    renderUserBadge();

    const pending = sessionStorage.getItem('meikova_relay_pending_route');
    if (pending) {
      sessionStorage.removeItem('meikova_relay_pending_route');
      history.replaceState(null, '', pending);
      const route = getRouteStateFromUrl();
      if (route.room && ['remote', 'files', 'terminal', 'tasks'].includes(route.view)) {
        currentRoom = route.room;
        currentPin = route.pin || sessionStorage.getItem('meikova_relay_pin_' + route.room) || '';
        if (route.browsePath) remoteCurrentPath = route.browsePath;
        switchView(route.view, false);
        syncUrlWithState(true);
        startRemoteSession(defaultWsUrl, route.room, currentPin);
        return;
      }
      switchView(route.view, false);
      syncUrlWithState(true);
      return;
    }

    switchView('dashboard', true);
    loadDeviceFleet();
  }

  function renderUserBadge() {
    if (currentUser) {
      userNameDisplay.textContent = currentUser.username;
      userNameDisplay.title = currentUser.username;
      userBadge.classList.remove('hidden');
      btnNavLogin?.classList.add('hidden');
      if (txtLandingStart) {
        txtLandingStart.setAttribute('data-i18n', 'landing.btn_dashboard');
        txtLandingStart.textContent = t('landing.btn_dashboard');
      }
    } else {
      userBadge.classList.add('hidden');
      btnNavLogin?.classList.remove('hidden');
      if (txtLandingStart) {
        txtLandingStart.setAttribute('data-i18n', 'landing.btn_start');
        txtLandingStart.textContent = t('landing.btn_start');
      }
    }
    try {
      updateInstallModalContent();
      updateRelayModalData();
    } catch (_) {}
  }

  // --- GOOGLE SIGN-IN (GIS + DESKTOP RFC 8252) ---
  let googleClientIdCache = null;

  async function initGoogleSignIn() {
    const btnGoogle = document.getElementById('btn-ambient-google');
    if (btnGoogle) {
      btnGoogle.addEventListener('click', triggerGoogleAuth);
    }

    // Background One Tap initialize if GIS client is loaded
    if (typeof google !== 'undefined' && google.accounts && google.accounts.id) {
      try {
        if (!googleClientIdCache) {
          const confRes = await apiFetch('/api/auth/google/config');
          if (confRes && confRes.success && confRes.client_id) {
            googleClientIdCache = confRes.client_id;
          }
        }
        if (googleClientIdCache) {
          google.accounts.id.initialize({
            client_id: googleClientIdCache,
            callback: handleGoogleCredentialResponse,
            auto_select: false
          });
        }
      } catch (_) {}
    }
  }

  async function triggerGoogleAuth() {
    const isMobileDevice = /android|iphone|ipad|ipod/i.test(navigator.userAgent);
    const isDesktopApp = typeof window !== 'undefined' && Boolean(window.pywebview);

    if (isDesktopApp) {
      return startDesktopGoogleAuth();
    }

    try {
      showToast(t('toast.google_connecting'), 'info');
      const source = isMobileDevice ? 'mobile' : 'web';
      const res = await apiFetch(`/api/auth/google/url?source=${source}`);
      if (!res.success || !res.auth_url) {
        showToast(res.error || t('toast.oauth_not_configured'), 'error');
        return;
      }

      if (isMobileDevice) {
        window.location.href = res.auth_url;
        return;
      }

      const popup = window.open(res.auth_url, 'MeikovaGoogleAuth', 'width=520,height=640,menubar=no,toolbar=no,location=no');
      if (!popup || popup.closed || typeof popup.closed === 'undefined') {
        window.location.href = res.auth_url;
        return;
      }

      const ticket = res.ticket;
      let isDone = false;

      const onMessage = (event) => {
        if (event.data && event.data.type === 'GOOGLE_AUTH_SUCCESS' && event.data.token) {
          isDone = true;
          window.removeEventListener('message', onMessage);
          clearInterval(pollTimer);
          handleAuthSuccess(event.data);
          showToast(t('toast.google_success'), 'success');
        }
      };
      window.addEventListener('message', onMessage);

      const pollTimer = setInterval(async () => {
        if (isDone) return;
        try {
          const pollRes = await apiFetch(`/api/auth/google/poll?ticket=${ticket}`);
          if (pollRes.success && pollRes.token) {
            isDone = true;
            clearInterval(pollTimer);
            window.removeEventListener('message', onMessage);
            try { if (popup && !popup.closed) popup.close(); } catch (_) {}
            handleAuthSuccess(pollRes);
            showToast(t('toast.google_success'), 'success');
          }
        } catch (_) {}
      }, 1200);

      setTimeout(() => {
        clearInterval(pollTimer);
        window.removeEventListener('message', onMessage);
      }, 180000);
    } catch (e) {
      showToast(t('toast.generic_error', { message: e.message }), 'error');
    }
  }

  async function startDesktopGoogleAuth() {
    try {
      const isMobileDevice = /android|iphone|ipad|ipod/i.test(navigator.userAgent);
      const isDesktopApp = typeof window !== 'undefined' && Boolean(window.pywebview);
      const source = isDesktopApp ? 'desktop' : (isMobileDevice ? 'mobile' : 'desktop');
      const res = await apiFetch(`/api/auth/google/url?source=${source}`);
      if (!res.success || !res.auth_url) {
        showToast(res.error || t('toast.oauth_no_url'), 'error');
        return;
      }
      if (window.pywebview && window.pywebview.api && window.pywebview.api.open_external_url) {
        window.pywebview.api.open_external_url(res.auth_url);
      } else {
        window.open(res.auth_url, '_blank');
      }
      showToast(t('toast.google_opening_browser'), 'info');

      const ticket = res.ticket;
      const pollTimer = setInterval(async () => {
        try {
          const pollRes = await apiFetch(`/api/auth/google/poll?ticket=${ticket}`);
          if (pollRes.success && pollRes.token) {
            clearInterval(pollTimer);
            handleAuthSuccess(pollRes);
            showToast(t('toast.google_success'), 'success');
          }
        } catch (_) {}
      }, 1500);
      setTimeout(() => clearInterval(pollTimer), 180000);
    } catch (e) {
      showToast(t('toast.generic_error', { message: e.message }), 'error');
    }
  }

  async function handleGoogleCredentialResponse(response) {
    try {
      const res = await apiFetch('/api/auth/google', 'POST', {
        credential: response.credential
      });
      if (res.success && res.token) {
        handleAuthSuccess(res);
      } else {
        authError.textContent = res.message || 'Google đăng nhập thất bại';
        authError.classList.remove('hidden');
      }
    } catch (err) {
      authError.textContent = `Lỗi: ${err.message}`;
      authError.classList.remove('hidden');
    }
  }

  initGoogleSignIn();

  function initUniversalSSO() {
    const btnSso = document.getElementById('btn-sso-gateway');
    if (btnSso) {
      btnSso.addEventListener('click', () => {
        const authGatewayUrl = window.MEIKOVA_AUTH_URL || (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' ? 'http://127.0.0.1:8990' : 'https://meikova-auth.onrender.com');
        const origin = window.location.origin;
        const ssoUrl = `${authGatewayUrl}/login?client_id=relay&origin=${encodeURIComponent(origin)}`;
        const w = 400, h = 540;
        const left = Math.max(0, (window.screen.width - w) / 2);
        const top = Math.max(0, (window.screen.height - h) / 2);
        window.open(ssoUrl, 'meikova_sso', `width=${w},height=${h},left=${left},top=${top},status=no,toolbar=no,menubar=no`);
      });
    }

    window.addEventListener('message', (event) => {
      if (event.data && event.data.type === 'MEIKOVA_SSO_SUCCESS') {
        const { token, user } = event.data;
        if (token) {
          handleAuthSuccess({ token, user });
          showToast(t('toast.meikova_id_success'), 'success');
        }
      }
    });
  }
  initUniversalSSO();

  // --- AMBIENT INFINITY TELEMETRY CANVAS 2D VISUALIZER (/ambient-instrument-ui) ---
  let landingCanvasAnimId = null;
  let landingCanvasInited = false;
  const landingPointer = { x: -999, y: -999, active: false, dragging: false, lastX: 0, lastY: 0, rotX: 0.28, rotY: -0.22, velX: 0, velY: 0, zoom: 1.0 };

  function initLandingCanvas() {
    if (!landingCanvas) return;
    const ctx = landingCanvas.getContext('2d');
    if (!ctx) return;

    function resizeCanvas() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = landingCanvas.getBoundingClientRect();
      const w = rect.width || landingCanvas.parentElement?.clientWidth || window.innerWidth;
      const h = rect.height || landingCanvas.parentElement?.clientHeight || 600;
      landingCanvas.width = Math.round(w * dpr);
      landingCanvas.height = Math.round(h * dpr);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.scale(dpr, dpr);
    }
    resizeCanvas();
    requestAnimationFrame(resizeCanvas);
    window.addEventListener('resize', resizeCanvas);
    if (window.ResizeObserver && landingCanvas.parentElement) {
      const ro = new ResizeObserver(() => resizeCanvas());
      ro.observe(landingCanvas.parentElement);
    }

    // Track mouse on hero arena parent for seamless response
    const arenaEl = landingCanvas.parentElement || landingCanvas;
    arenaEl.addEventListener('mousemove', (e) => {
      const rect = landingCanvas.getBoundingClientRect();
      const nx = e.clientX - rect.left;
      const ny = e.clientY - rect.top;
      if (landingPointer.dragging) {
        const dx = nx - landingPointer.lastX;
        const dy = ny - landingPointer.lastY;
        landingPointer.rotY += dx * 0.0065;
        landingPointer.rotX = Math.max(-1.1, Math.min(1.1, landingPointer.rotX + dy * 0.0065));
        landingPointer.velY = dx * 0.002;
        landingPointer.velX = dy * 0.002;
      }
      landingPointer.lastX = nx;
      landingPointer.lastY = ny;
      landingPointer.x = nx;
      landingPointer.y = ny;
      landingPointer.active = true;
    });
    arenaEl.addEventListener('mousedown', (e) => {
      if (e.target.closest('button, input, a, select, form')) return;
      const rect = landingCanvas.getBoundingClientRect();
      landingPointer.dragging = true;
      landingPointer.lastX = e.clientX - rect.left;
      landingPointer.lastY = e.clientY - rect.top;
    });
    window.addEventListener('mouseup', () => {
      landingPointer.dragging = false;
    });
    arenaEl.addEventListener('touchstart', (e) => {
      if (!e.touches || !e.touches[0] || e.target.closest('button, input, a, select, form')) return;
      const rect = landingCanvas.getBoundingClientRect();
      landingPointer.dragging = true;
      landingPointer.active = true;
      landingPointer.lastX = e.touches[0].clientX - rect.left;
      landingPointer.lastY = e.touches[0].clientY - rect.top;
    }, { passive: true });
    arenaEl.addEventListener('touchmove', (e) => {
      if (!landingPointer.dragging || !e.touches || !e.touches[0]) return;
      const rect = landingCanvas.getBoundingClientRect();
      const nx = e.touches[0].clientX - rect.left;
      const ny = e.touches[0].clientY - rect.top;
      const dx = nx - landingPointer.lastX;
      const dy = ny - landingPointer.lastY;
      landingPointer.rotY += dx * 0.0065;
      landingPointer.rotX = Math.max(-1.1, Math.min(1.1, landingPointer.rotX + dy * 0.0065));
      landingPointer.lastX = nx;
      landingPointer.lastY = ny;
      landingPointer.x = nx;
      landingPointer.y = ny;
    }, { passive: true });
    arenaEl.addEventListener('touchend', () => {
      landingPointer.dragging = false;
    }, { passive: true });
    arenaEl.addEventListener('mouseleave', () => {
      landingPointer.active = false;
      landingPointer.dragging = false;
    });

    // Interactive Shockwave Ripples on Click
    const ripples = [];
    arenaEl.addEventListener('click', (e) => {
      const rect = landingCanvas.getBoundingClientRect();
      ripples.push({
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        r: 6,
        maxR: 320,
        alpha: 0.85
      });
    });

    // Ambient Quantum Stardust Particles (Interconnected Micro-Constellations)
    const dustCount = 56;
    const dustParticles = [];
    for (let i = 0; i < dustCount; i++) {
      dustParticles.push({
        x: Math.random() * (window.innerWidth || 1400),
        y: Math.random() * 800,
        vx: (Math.random() - 0.5) * 0.22,
        vy: -0.10 - Math.random() * 0.20,
        r: 0.7 + Math.random() * 1.5,
        alpha: 0.15 + Math.random() * 0.45,
        hue: Math.random() < 0.4 ? 150 : (Math.random() < 0.7 ? 200 : 38)
      });
    }

    // Extended Multi-Tier Harmonic Tension Chords (28 Precision Filaments)
    const chordPairs = [
      // Left Loop (Host Workstation cluster - Amber / Copper / Emerald / Mint)
      { t1: Math.PI * 0.62, t2: Math.PI * 1.38, cpOffset: -0.15, color: 'rgba(245, 158, 11, ' },
      { t1: Math.PI * 0.72, t2: Math.PI * 1.28, cpOffset: -0.25, color: 'rgba(34, 197, 94, ' },
      { t1: Math.PI * 0.55, t2: Math.PI * 1.45, cpOffset: -0.08, color: 'rgba(245, 158, 11, ' },
      { t1: Math.PI * 0.85, t2: Math.PI * 1.15, cpOffset: -0.35, color: 'rgba(34, 197, 94, ' },
      { t1: Math.PI * 0.92, t2: Math.PI * 1.08, cpOffset: -0.42, color: 'rgba(234, 88, 12, ' },
      { t1: Math.PI * 0.68, t2: Math.PI * 1.32, cpOffset: -0.20, color: 'rgba(16, 185, 129, ' },
      { t1: Math.PI * 0.78, t2: Math.PI * 1.22, cpOffset: -0.30, color: 'rgba(245, 158, 11, ' },
      { t1: Math.PI * 0.58, t2: Math.PI * 1.42, cpOffset: -0.10, color: 'rgba(34, 197, 94, ' },
      { t1: Math.PI * 0.88, t2: Math.PI * 1.12, cpOffset: -0.38, color: 'rgba(234, 88, 12, ' },
      { t1: Math.PI * 0.95, t2: Math.PI * 1.05, cpOffset: -0.45, color: 'rgba(245, 158, 11, ' },

      // Right Loop (Remote Client cluster - Sky Cyan / Electric Slate / Indigo / Violet)
      { t1: Math.PI * 0.18, t2: Math.PI * 1.82, cpOffset: 0.25, color: 'rgba(131, 232, 172, ' },
      { t1: Math.PI * 0.28, t2: Math.PI * 1.72, cpOffset: 0.15, color: 'rgba(96, 165, 250, ' },
      { t1: Math.PI * 0.08, t2: Math.PI * 1.92, cpOffset: 0.35, color: 'rgba(131, 232, 172, ' },
      { t1: Math.PI * 0.36, t2: Math.PI * 1.64, cpOffset: 0.08, color: 'rgba(129, 140, 248, ' },
      { t1: Math.PI * 0.42, t2: Math.PI * 1.58, cpOffset: 0.02, color: 'rgba(131, 232, 172, ' },
      { t1: Math.PI * 0.22, t2: Math.PI * 1.78, cpOffset: 0.20, color: 'rgba(167, 139, 250, ' },
      { t1: Math.PI * 0.12, t2: Math.PI * 1.88, cpOffset: 0.30, color: 'rgba(131, 232, 172, ' },
      { t1: Math.PI * 0.32, t2: Math.PI * 1.68, cpOffset: 0.12, color: 'rgba(96, 165, 250, ' },
      { t1: Math.PI * 0.04, t2: Math.PI * 1.96, cpOffset: 0.40, color: 'rgba(129, 140, 248, ' },
      { t1: Math.PI * 0.38, t2: Math.PI * 1.62, cpOffset: 0.05, color: 'rgba(131, 232, 172, ' },

      // Trans-Lobe Nexus Crossing Bridges (Outbound Relay Telemetry)
      { t1: Math.PI * 0.48, t2: Math.PI * 1.52, cpOffset: 0, color: 'rgba(255, 255, 255, ' },
      { t1: Math.PI * 0.52, t2: Math.PI * 1.48, cpOffset: 0, color: 'rgba(131, 232, 172, ' },
      { t1: Math.PI * 0.32, t2: Math.PI * 1.25, cpOffset: 0, color: 'rgba(131, 232, 172, ' },
      { t1: Math.PI * 0.68, t2: Math.PI * 1.75, cpOffset: 0, color: 'rgba(245, 158, 11, ' },
      { t1: Math.PI * 0.46, t2: Math.PI * 1.54, cpOffset: 0, color: 'rgba(226, 232, 240, ' },
      { t1: Math.PI * 0.54, t2: Math.PI * 1.46, cpOffset: 0, color: 'rgba(131, 232, 172, ' },
      { t1: Math.PI * 0.38, t2: Math.PI * 1.30, cpOffset: 0, color: 'rgba(96, 165, 250, ' },
      { t1: Math.PI * 0.62, t2: Math.PI * 1.70, cpOffset: 0, color: 'rgba(34, 197, 94, ' }
    ];

    let lastTime = performance.now();
    let smoothOffsetX = 0;
    let smoothOffsetY = 0;
    const NUM_BLOCKS = 240;

    function render(now) {
      if (currentView !== 'landing') return;
      const dt = Math.min((now - lastTime) / 1000, 0.08);
      lastTime = now;

      const rect = landingCanvas.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      if (w <= 0 || h <= 0) {
        landingCanvasAnimId = requestAnimationFrame(render);
        return;
      }

      ctx.clearRect(0, 0, w, h);

      // --- 0. Smooth Magnetic Parallax ---
      if (landingPointer.active) {
        const tx = (landingPointer.x - w / 2) * 0.035;
        const ty = (landingPointer.y - h / 2) * 0.035;
        smoothOffsetX += (tx - smoothOffsetX) * 0.06;
        smoothOffsetY += (ty - smoothOffsetY) * 0.06;
      } else {
        smoothOffsetX += (0 - smoothOffsetX) * 0.04;
        smoothOffsetY += (0 - smoothOffsetY) * 0.04;
      }

      // --- 1. Lemniscate Geometry Definition (Horizontal Figure-8 ∞) ---
      const cx = w * 0.5 + smoothOffsetX;
      const cy = h * 0.49 + smoothOffsetY;
      // Proportions: Majestic scale spanning across hero stage, framing content
      const isMobile = w < 1080;
      const scaleX = isMobile
        ? Math.max(340, Math.min(w * 0.46, 520))
        : Math.max(560, Math.min(w * 0.48, 920));
      const scaleY = isMobile
        ? Math.max(280, Math.min(h * 0.42, 480))
        : Math.max(480, Math.min(h * 0.74, 720));

      if (!landingPointer.dragging) {
        landingPointer.rotY += 0.0018 + landingPointer.velY;
        landingPointer.rotX += landingPointer.velX;
        landingPointer.velX *= 0.94;
        landingPointer.velY *= 0.94;
      }
      const cosRY = Math.cos(landingPointer.rotY * 0.35);
      const sinRY = Math.sin(landingPointer.rotY * 0.35);
      const cosRX = Math.cos(landingPointer.rotX * 0.35);
      const sinRX = Math.sin(landingPointer.rotX * 0.35);
      const fov = 900;

      function project3D(x3, y3, z3) {
        const rx1 = x3 * cosRY - z3 * sinRY;
        const rz1 = x3 * sinRY + z3 * cosRY;
        const ry2 = y3 * cosRX - rz1 * sinRX;
        const rz2 = y3 * sinRX + rz1 * cosRX;
        const persp = fov / Math.max(220, fov + rz2);
        return {
          x: cx + rx1 * persp,
          y: cy + ry2 * persp,
          z: rz2,
          scale: persp
        };
      }

      function getPoint(t) {
        const sinT = Math.sin(t);
        const cosT = Math.cos(t);
        const denom = 1 + sinT * sinT;
        const rawX = (scaleX * cosT) / denom;
        const rawY = (scaleY * sinT * cosT) / denom;
        const rawZ = Math.sin(t * 2) * (scaleY * 0.22);
        return project3D(rawX, rawY, rawZ);
      }

      function getTangentAngle(t) {
        const delta = 0.002;
        const pA = getPoint(t - delta);
        const pB = getPoint(t + delta);
        return Math.atan2(pB.y - pA.y, pB.x - pA.x);
      }

      // --- 2. Ambient Deep Atmospheric Nebulas & Caustic Shimmer ---
      const pulseT = Math.sin(now * 0.0012) * 0.02;
      // Left Lobe Nebula (Host Station: Emerald-Amber glow)
      const gLeft = ctx.createRadialGradient(cx - scaleX * 0.55, cy, 0, cx - scaleX * 0.55, cy, scaleX * 0.75);
      gLeft.addColorStop(0, `rgba(245, 158, 11, ${0.10 + pulseT})`);
      gLeft.addColorStop(0.38, `rgba(34, 197, 94, ${0.06 + pulseT})`);
      gLeft.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = gLeft;
      ctx.beginPath();
      ctx.arc(cx - scaleX * 0.55, cy, scaleX * 0.75, 0, Math.PI * 2);
      ctx.fill();

      // Right Lobe Nebula (Remote Client: Cyan-Indigo glow)
      const gRight = ctx.createRadialGradient(cx + scaleX * 0.55, cy, 0, cx + scaleX * 0.55, cy, scaleX * 0.75);
      gRight.addColorStop(0, `rgba(131, 232, 172, ${0.11 + pulseT})`);
      gRight.addColorStop(0.38, `rgba(129, 140, 248, ${0.06 + pulseT})`);
      gRight.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = gRight;
      ctx.beginPath();
      ctx.arc(cx + scaleX * 0.55, cy, scaleX * 0.75, 0, Math.PI * 2);
      ctx.fill();

      // Center Relay Nexus Pulse
      const gNexus = ctx.createRadialGradient(cx, cy, 0, cx, cy, 180);
      gNexus.addColorStop(0, `rgba(255, 255, 255, ${0.05 + pulseT * 0.5})`);
      gNexus.addColorStop(0.45, 'rgba(131, 232, 172, 0.025)');
      gNexus.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = gNexus;
      ctx.beginPath();
      ctx.arc(cx, cy, 180, 0, Math.PI * 2);
      ctx.fill();

      // Longitudinal Magnetic Conduit Line connecting lobe foci
      ctx.beginPath();
      ctx.moveTo(cx - scaleX * 0.55, cy);
      ctx.lineTo(cx + scaleX * 0.55, cy);
      ctx.strokeStyle = `rgba(131, 232, 172, ${0.04 + pulseT * 0.5})`;
      ctx.lineWidth = 0.8;
      ctx.stroke();

      // --- 3. Internal Neural Telemetry Chords (Meikova Loop Arc Web) with Magnetic Pull ---
      chordPairs.forEach((cp, idx) => {
        const p1 = getPoint(cp.t1);
        const p2 = getPoint(cp.t2);
        const midX = (p1.x + p2.x) * 0.5;
        const midY = (p1.y + p2.y) * 0.5;
        let ctrlX = midX + (cx - midX) * 0.4 + cp.cpOffset * (scaleX * 0.16);
        let ctrlY = midY + (cy - midY) * 0.4 + Math.sin(now * 0.0008 + idx) * 16;

        // Subtle gravitational pull toward cursor on nearby chords
        if (landingPointer.active) {
          const dPtr = Math.hypot(ctrlX - landingPointer.x, ctrlY - landingPointer.y);
          if (dPtr < 160 && dPtr > 0) {
            const pull = (1 - dPtr / 160) * 18;
            ctrlX += (landingPointer.x - ctrlX) * (pull / dPtr);
            ctrlY += (landingPointer.y - ctrlY) * (pull / dPtr);
          }
        }

        const chordAlpha = 0.045 + 0.035 * Math.sin(now * 0.001 + idx * 0.7);
        ctx.beginPath();
        ctx.moveTo(p1.x, p1.y);
        ctx.quadraticCurveTo(ctrlX, ctrlY, p2.x, p2.y);
        ctx.strokeStyle = `${cp.color}${chordAlpha})`;
        ctx.lineWidth = 0.75;
        ctx.stroke();
      });

      // --- 4. Continuous Hairline Guide Rails & Precision Vernier Graduations ---
      const railSteps = 260;
      const trackThickness = 12;

      // Outer Rail
      ctx.beginPath();
      for (let r = 0; r <= railSteps; r++) {
        const rt = (r / railSteps) * Math.PI * 2;
        const rp = getPoint(rt);
        const rtheta = getTangentAngle(rt);
        const normX = -Math.sin(rtheta);
        const normY = Math.cos(rtheta);
        const rx = rp.x + normX * (trackThickness * 0.5 + 2);
        const ry = rp.y + normY * (trackThickness * 0.5 + 2);
        if (r === 0) ctx.moveTo(rx, ry);
        else ctx.lineTo(rx, ry);
      }
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 0.6;
      ctx.stroke();

      // Inner Rail
      ctx.beginPath();
      for (let r = 0; r <= railSteps; r++) {
        const rt = (r / railSteps) * Math.PI * 2;
        const rp = getPoint(rt);
        const rtheta = getTangentAngle(rt);
        const normX = -Math.sin(rtheta);
        const normY = Math.cos(rtheta);
        const rx = rp.x - normX * (trackThickness * 0.5 + 2);
        const ry = rp.y - normY * (trackThickness * 0.5 + 2);
        if (r === 0) ctx.moveTo(rx, ry);
        else ctx.lineTo(rx, ry);
      }
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 0.6;
      ctx.stroke();

      // Precision Vernier Caliper Scale Graduation Ticks on Outer Rail
      ctx.beginPath();
      for (let r = 0; r < railSteps; r += 4) {
        const rt = (r / railSteps) * Math.PI * 2;
        const rp = getPoint(rt);
        const rtheta = getTangentAngle(rt);
        const normX = -Math.sin(rtheta);
        const normY = Math.cos(rtheta);
        const isMajor = (r % 20 === 0);
        const tickLen = isMajor ? 6.5 : 3.2;
        const baseDist = trackThickness * 0.5 + 2;
        const x1 = rp.x + normX * baseDist;
        const y1 = rp.y + normY * baseDist;
        const x2 = rp.x + normX * (baseDist + tickLen);
        const y2 = rp.y + normY * (baseDist + tickLen);
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
      }
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.lineWidth = 0.7;
      ctx.stroke();

      // Milestone Numerical Micro-Stamps along the perimeter
      const milestoneIndices = [
        { t: 0, label: 'NODE-02 // 0.8ms' },
        { t: Math.PI * 0.25, label: 'CH-1 // 120FPS' },
        { t: Math.PI * 0.75, label: 'CH-2 // CTL' },
        { t: Math.PI, label: 'NODE-01 // HOST' },
        { t: Math.PI * 1.25, label: 'CH-3 // 4K-RDY' },
        { t: Math.PI * 1.75, label: 'CH-4 // TLS1.3' }
      ];
      ctx.save();
      ctx.font = '7.5px Consolas, monospace';
      ctx.fillStyle = 'rgba(255, 255, 255, 0.32)';
      milestoneIndices.forEach(ms => {
        const p = getPoint(ms.t);
        const th = getTangentAngle(ms.t);
        const normX = -Math.sin(th);
        const normY = Math.cos(th);
        const labelX = p.x + normX * 18;
        const labelY = p.y + normY * 18;
        ctx.fillText(ms.label, labelX - 22, labelY + 3);
      });
      ctx.restore();

      // --- 5. Orbiting Kinetic Energy Streams (Multi-Packet Photons) ---
      // Primary Comet 1: 120 FPS Video/Audio Downlink Stream
      const comet1T = (now * 0.00032) % (Math.PI * 2);
      const comet1Pos = getPoint(comet1T);

      // Primary Comet 2: Real-time Input Control Uplink Stream
      const comet2T = (now * 0.00028 + Math.PI) % (Math.PI * 2);
      const comet2Pos = getPoint(comet2T);

      // Multi-Speed High-Frequency Micro Data Blips
      const microPulses = [
        { t: (now * 0.00068) % (Math.PI * 2), color: '#83E8AC', size: 1.8 },
        { t: (now * 0.00062 + Math.PI * 0.5) % (Math.PI * 2), color: '#22C55E', size: 1.8 },
        { t: (now * 0.00054 + Math.PI * 1.2) % (Math.PI * 2), color: '#F59E0B', size: 1.6 },
        { t: (now * 0.00078 + Math.PI * 1.7) % (Math.PI * 2), color: '#FFFFFF', size: 2.0 }
      ];
      microPulses.forEach(mp => {
        const p = getPoint(mp.t);
        ctx.beginPath();
        ctx.arc(p.x, p.y, mp.size, 0, Math.PI * 2);
        ctx.fillStyle = mp.color;
        ctx.shadowColor = mp.color;
        ctx.shadowBlur = 6;
        ctx.fill();
      });
      ctx.shadowBlur = 0;

      // Trailing Sub-Photon Clusters for Comet 1
      const subOffsets1 = [-0.045, -0.095, -0.15];
      subOffsets1.forEach((offset, idx) => {
        const spPos = getPoint((comet1T + offset + Math.PI * 4) % (Math.PI * 2));
        ctx.beginPath();
        ctx.arc(spPos.x, spPos.y, 2.2 - idx * 0.5, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(131, 232, 172, ${0.75 - idx * 0.22})`;
        ctx.fill();
      });

      // Trailing Sub-Photon Clusters for Comet 2
      const subOffsets2 = [-0.045, -0.095, -0.15];
      subOffsets2.forEach((offset, idx) => {
        const spPos = getPoint((comet2T + offset + Math.PI * 4) % (Math.PI * 2));
        ctx.beginPath();
        ctx.arc(spPos.x, spPos.y, 2.2 - idx * 0.5, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(34, 197, 94, ${0.75 - idx * 0.22})`;
        ctx.fill();
      });

      // --- 6. Discrete Telemetry Blocks / Data Cells along Loop (240 Segments) ---
      for (let i = 0; i < NUM_BLOCKS; i++) {
        const bt = (i / NUM_BLOCKS) * Math.PI * 2;
        const bp = getPoint(bt);
        const btheta = getTangentAngle(bt);

        let blkW = 7.2;
        let blkH = 4.6;
        let blkAlpha = 0.38 + 0.14 * Math.sin(i * 3.7 + now * 0.001);

        // Distance from pointer (magnetic hover expansion)
        if (landingPointer.active) {
          const dPtr = Math.hypot(bp.x - landingPointer.x, bp.y - landingPointer.y);
          if (dPtr < 140) {
            const boost = (1 - dPtr / 140);
            blkW += boost * 4.2;
            blkH += boost * 3.2;
            blkAlpha = Math.min(1.0, blkAlpha + boost * 0.55);
          }
        }

        // Distance from ripples (shockwave excitation)
        for (let ri = 0; ri < ripples.length; ri++) {
          const rp = ripples[ri];
          const dR = Math.hypot(bp.x - rp.x, bp.y - rp.y);
          if (Math.abs(dR - rp.r) < 32) {
            const waveBoost = (1 - Math.abs(dR - rp.r) / 32) * (rp.alpha / 0.85);
            blkW += waveBoost * 4.5;
            blkH += waveBoost * 3.6;
            blkAlpha = Math.min(1.0, blkAlpha + waveBoost * 0.65);
          }
        }

        // Trail from Comet 1 (Video Stream)
        const diff1 = (bt - comet1T + Math.PI * 4) % (Math.PI * 2);
        if (diff1 > (Math.PI * 2 - 0.52) || diff1 < 0.02) {
          const tailProgress = diff1 < 0.02 ? 1.0 : (1 - (Math.PI * 2 - diff1) / 0.52);
          blkW += tailProgress * 3.2;
          blkH += tailProgress * 2.2;
          blkAlpha = Math.min(1.0, blkAlpha + tailProgress * 0.70);
        }

        // Trail from Comet 2 (Input Stream)
        const diff2 = (bt - comet2T + Math.PI * 4) % (Math.PI * 2);
        if (diff2 > (Math.PI * 2 - 0.52) || diff2 < 0.02) {
          const tailProgress = diff2 < 0.02 ? 1.0 : (1 - (Math.PI * 2 - diff2) / 0.52);
          blkW += tailProgress * 3.2;
          blkH += tailProgress * 2.2;
          blkAlpha = Math.min(1.0, blkAlpha + tailProgress * 0.70);
        }

        // Color coding by topological position:
        const normX = (bp.x - cx) / scaleX;
        let colorStr = '';
        if (normX < -0.15) {
          // Host cluster: Amber (#F59E0B) to Emerald (#22C55E)
          const mix = (-normX - 0.15) / 0.85;
          const r = Math.round(245 * (1 - mix * 0.5) + 34 * (mix * 0.5));
          const g = Math.round(158 * (1 - mix * 0.5) + 197 * (mix * 0.5));
          const b = Math.round(11 * (1 - mix * 0.5) + 94 * (mix * 0.5));
          colorStr = `rgba(${r}, ${g}, ${b}, ${blkAlpha})`;
        } else if (normX > 0.15) {
          // Client cluster: Sky Cyan (#83E8AC) to Electric Slate/Indigo (#818CF8)
          const mix = (normX - 0.15) / 0.85;
          const r = Math.round(56 * (1 - mix) + 129 * mix);
          const g = Math.round(189 * (1 - mix) + 140 * mix);
          const b = Math.round(248 * (1 - mix) + 248 * mix);
          colorStr = `rgba(${r}, ${g}, ${b}, ${blkAlpha})`;
        } else {
          // Relay Nexus Core: Luminous Cyan-White
          colorStr = `rgba(226, 232, 240, ${blkAlpha * 1.15})`;
        }

        ctx.save();
        ctx.translate(bp.x, bp.y);
        ctx.rotate(btheta);
        ctx.fillStyle = colorStr;
        ctx.beginPath();
        if (ctx.roundRect) {
          ctx.roundRect(-blkW / 2, -blkH / 2, blkW, blkH, 1.2);
        } else {
          ctx.rect(-blkW / 2, -blkH / 2, blkW, blkH);
        }
        ctx.fill();
        ctx.restore();
      }

      // --- 7. Draw Comet Heads with Radial Bloom & Optical Flares ---
      function drawPhotonHead(pos, rColor, glowColor, flareColor) {
        // Multi-stage radial bloom halo
        const g = ctx.createRadialGradient(pos.x, pos.y, 0, pos.x, pos.y, 46);
        g.addColorStop(0, 'rgba(255, 255, 255, 0.98)');
        g.addColorStop(0.2, glowColor);
        g.addColorStop(0.55, flareColor);
        g.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, 46, 0, Math.PI * 2);
        ctx.fill();

        // Intense core dot
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = '#FFFFFF';
        ctx.shadowColor = glowColor;
        ctx.shadowBlur = 14;
        ctx.fill();
        ctx.shadowBlur = 0;

        // Subtle optical flare crosshair
        ctx.beginPath();
        ctx.moveTo(pos.x - 20, pos.y);
        ctx.lineTo(pos.x + 20, pos.y);
        ctx.moveTo(pos.x, pos.y - 20);
        ctx.lineTo(pos.x, pos.y + 20);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
        ctx.lineWidth = 0.9;
        ctx.stroke();
      }

      // Comet 1: Cyan / Electric Blue (Video Stream 120 FPS)
      drawPhotonHead(comet1Pos, '#FFFFFF', 'rgba(131, 232, 172, 0.85)', 'rgba(131, 232, 172, 0.22)');
      // Comet 2: Amber / Emerald (Input Stream)
      drawPhotonHead(comet2Pos, '#FFFFFF', 'rgba(245, 158, 11, 0.85)', 'rgba(34, 197, 94, 0.22)');

      // --- 8. Center Relay Hub Nexus (Rotating Holographic Gimbal Reticle) ---
      const dC1 = Math.hypot(comet1Pos.x - cx, comet1Pos.y - cy);
      const dC2 = Math.hypot(comet2Pos.x - cx, comet2Pos.y - cy);
      const isNexusActive = (dC1 < 42 || dC2 < 42);
      const nexusAlpha = isNexusActive ? 0.65 : 0.22;

      // Optical flare pulse when comet crosses singularity
      if (isNexusActive) {
        const gBurst = ctx.createRadialGradient(cx, cy, 0, cx, cy, 84);
        gBurst.addColorStop(0, 'rgba(255, 255, 255, 0.40)');
        gBurst.addColorStop(0.35, 'rgba(131, 232, 172, 0.22)');
        gBurst.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = gBurst;
        ctx.beginPath();
        ctx.arc(cx, cy, 84, 0, Math.PI * 2);
        ctx.fill();
      }

      // Inner Rotating Ring (Clockwise)
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(now * 0.0008);
      ctx.beginPath();
      ctx.arc(0, 0, 16, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(131, 232, 172, ${nexusAlpha * 1.2})`;
      ctx.lineWidth = 0.9;
      ctx.stroke();
      for (let a = 0; a < 4; a++) {
        const ang = (a * Math.PI) / 2;
        ctx.beginPath();
        ctx.moveTo(Math.cos(ang) * 13, Math.sin(ang) * 13);
        ctx.lineTo(Math.cos(ang) * 19, Math.sin(ang) * 19);
        ctx.strokeStyle = `rgba(255, 255, 255, ${nexusAlpha * 0.9})`;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.restore();

      // Outer Rotating Dashed Ring (Counter-Clockwise)
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-now * 0.0005);
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.arc(0, 0, 32, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(255, 255, 255, ${nexusAlpha * 0.8})`;
      ctx.lineWidth = 0.7;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      // Cardinal Reticle Crosshair Spikes
      ctx.beginPath();
      ctx.moveTo(cx - 44, cy); ctx.lineTo(cx - 24, cy);
      ctx.moveTo(cx + 24, cy); ctx.lineTo(cx + 44, cy);
      ctx.moveTo(cx, cy - 44); ctx.lineTo(cx, cy - 24);
      ctx.moveTo(cx, cy + 24); ctx.lineTo(cx, cy + 44);
      ctx.strokeStyle = `rgba(131, 232, 172, ${nexusAlpha * 0.9})`;
      ctx.lineWidth = 1;
      ctx.stroke();

      // 3D Interactive Gyroscope Orbital Rings & Depth Nodes
      const ringCount = 3;
      for (let rg = 0; rg < ringCount; rg++) {
        const ringRadius = (isMobile ? 95 : 155) + rg * 38;
        const ringSteps = 48;
        ctx.beginPath();
        for (let rs = 0; rs <= ringSteps; rs++) {
          const ang = (rs / ringSteps) * Math.PI * 2;
          const tilt = (rg - 1) * 0.65 + now * 0.0004 * (rg % 2 === 0 ? 1 : -1);
          const rx3 = Math.cos(ang) * ringRadius;
          const ry3 = Math.sin(ang) * ringRadius * Math.cos(tilt);
          const rz3 = Math.sin(ang) * ringRadius * Math.sin(tilt);
          const pt3 = project3D(rx3, ry3, rz3);
          if (rs === 0) ctx.moveTo(pt3.x, pt3.y);
          else ctx.lineTo(pt3.x, pt3.y);
        }
        ctx.strokeStyle = rg === 0 ? 'rgba(131, 232, 172, 0.16)' : (rg === 1 ? 'rgba(34, 197, 94, 0.14)' : 'rgba(245, 158, 11, 0.12)');
        ctx.lineWidth = 0.85;
        ctx.stroke();
      }

      // Center Singularity Core Pip
      ctx.beginPath();
      ctx.arc(cx, cy, isNexusActive ? 3.5 : 2.2, 0, Math.PI * 2);
      ctx.fillStyle = isNexusActive ? '#FFFFFF' : 'rgba(131, 232, 172, 0.9)';
      if (isNexusActive) {
        ctx.shadowColor = '#83E8AC';
        ctx.shadowBlur = 12;
      }
      ctx.fill();
      ctx.shadowBlur = 0;

      // Nexus Telemetry Label
      ctx.font = '7.5px Consolas, monospace';
      ctx.fillStyle = `rgba(255, 255, 255, ${nexusAlpha * 0.85})`;
      ctx.fillText('NEXUS // RELAY', cx - 28, cy + 46);

      // --- 9. Node Milestone Brackets at Outer Vertices ---
      // Left Host Station Milestone (t = π)
      const pHost = getPoint(Math.PI);
      ctx.save();
      ctx.font = '8px Consolas, monospace';
      ctx.fillStyle = 'rgba(245, 158, 11, 0.45)';
      ctx.fillText('NODE-01 // HOST WORKSTATION', pHost.x - 128, pHost.y - 12);
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.35)';
      ctx.lineWidth = 0.8;
      const bx = pHost.x - 8, by = pHost.y - 8, bw = 16, bh = 16;
      ctx.beginPath();
      ctx.moveTo(bx, by + 4); ctx.lineTo(bx, by); ctx.lineTo(bx + 4, by);
      ctx.moveTo(bx + bw - 4, by); ctx.lineTo(bx + bw, by); ctx.lineTo(bx + bw, by + 4);
      ctx.moveTo(bx, by + bh - 4); ctx.lineTo(bx, by + bh); ctx.lineTo(bx + 4, by + bh);
      ctx.moveTo(bx + bw - 4, by + bh); ctx.lineTo(bx + bw, by + bh); ctx.lineTo(bx + bw, by + bh - 4);
      ctx.stroke();
      ctx.restore();

      // Right Client Cockpit Milestone (t = 0)
      const pClient = getPoint(0);
      ctx.save();
      ctx.font = '8px Consolas, monospace';
      ctx.fillStyle = 'rgba(131, 232, 172, 0.45)';
      ctx.fillText('NODE-02 // CLIENT COCKPIT', pClient.x + 16, pClient.y - 12);
      ctx.strokeStyle = 'rgba(131, 232, 172, 0.35)';
      ctx.lineWidth = 0.8;
      const rx = pClient.x - 8, ry = pClient.y - 8, rw = 16, rh = 16;
      ctx.beginPath();
      ctx.moveTo(rx, ry + 4); ctx.lineTo(rx, ry); ctx.lineTo(rx + 4, ry);
      ctx.moveTo(rx + rw - 4, ry); ctx.lineTo(rx + rw, ry); ctx.lineTo(rx + rw, ry + 4);
      ctx.moveTo(rx, ry + rh - 4); ctx.lineTo(rx, ry + rh); ctx.lineTo(rx + 4, ry + rh);
      ctx.moveTo(rx + rw - 4, ry + rh); ctx.lineTo(rx + rw, ry + rh); ctx.lineTo(rx + rw, ry + rh - 4);
      ctx.stroke();
      ctx.restore();

      // --- 10. Interactive Signal Vector Tether to Cursor ---
      if (landingPointer.active) {
        let minDistSq = Infinity;
        let nearestP = null;
        const testSteps = 60;
        for (let ts = 0; ts < testSteps; ts++) {
          const tt = (ts / testSteps) * Math.PI * 2;
          const tp = getPoint(tt);
          const dSq = (tp.x - landingPointer.x) ** 2 + (tp.y - landingPointer.y) ** 2;
          if (dSq < minDistSq) {
            minDistSq = dSq;
            nearestP = tp;
          }
        }
        const dist = Math.sqrt(minDistSq);
        if (dist < 180 && nearestP) {
          const tetherAlpha = (1 - dist / 180) * 0.35;
          ctx.beginPath();
          ctx.moveTo(landingPointer.x, landingPointer.y);
          ctx.lineTo(nearestP.x, nearestP.y);
          ctx.strokeStyle = `rgba(131, 232, 172, ${tetherAlpha})`;
          ctx.lineWidth = 0.75;
          ctx.setLineDash([2, 4]);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.beginPath();
          ctx.arc(nearestP.x, nearestP.y, 5, 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(131, 232, 172, ${tetherAlpha * 1.5})`;
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.font = '7px Consolas, monospace';
          ctx.fillStyle = `rgba(131, 232, 172, ${tetherAlpha * 1.8})`;
          ctx.fillText(`LOCK // ${Math.round(dist)}px`, landingPointer.x + 10, landingPointer.y - 10);
        }
      }

      // --- 11. Ambient Quantum Dust & Interconnected Constellations ---
      dustParticles.forEach(p => {
        p.x += p.vx;
        p.y += p.vy;
        if (p.y < 0) { p.y = h; p.x = Math.random() * w; }
        if (p.x < 0) p.x = w;
        if (p.x > w) p.x = 0;

        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        let col = `rgba(131, 232, 172, ${p.alpha})`;
        if (p.hue === 150) col = `rgba(34, 197, 94, ${p.alpha})`;
        else if (p.hue === 38) col = `rgba(245, 158, 11, ${p.alpha})`;
        ctx.fillStyle = col;
        ctx.fill();
      });

      // Micro-constellation Webbing between nearby dust
      for (let di = 0; di < dustParticles.length; di++) {
        const p1 = dustParticles[di];
        for (let dj = di + 1; dj < dustParticles.length; dj++) {
          const p2 = dustParticles[dj];
          const dx = p1.x - p2.x;
          const dy = p1.y - p2.y;
          const dSq = dx * dx + dy * dy;
          if (dSq < 4225) { // 65^2
            const d = Math.sqrt(dSq);
            const alpha = (1 - d / 65) * 0.12 * Math.min(p1.alpha, p2.alpha);
            ctx.beginPath();
            ctx.moveTo(p1.x, p1.y);
            ctx.lineTo(p2.x, p2.y);
            ctx.strokeStyle = `rgba(131, 232, 172, ${alpha})`;
            ctx.lineWidth = 0.6;
            ctx.stroke();
          }
        }
      }

      // --- 12. Dual Chromatic Shockwave Ripples on Click ---
      for (let ri = ripples.length - 1; ri >= 0; ri--) {
        const rp = ripples[ri];
        rp.r += dt * 380;
        rp.alpha *= 0.93;
        if (rp.r > rp.maxR || rp.alpha < 0.02) {
          ripples.splice(ri, 1);
          continue;
        }
        // Primary Ring (Cyan)
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(131, 232, 172, ${rp.alpha * 0.75})`;
        ctx.lineWidth = 1.6;
        ctx.shadowColor = '#83E8AC';
        ctx.shadowBlur = 10;
        ctx.stroke();
        ctx.shadowBlur = 0;

        // Secondary Outer Harmonic Ring (Emerald)
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, Math.max(0, rp.r - 8), 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(34, 197, 94, ${rp.alpha * 0.45})`;
        ctx.lineWidth = 0.8;
        ctx.stroke();
      }

      landingCanvasAnimId = requestAnimationFrame(render);
    }

    landingCanvasInited = true;
    landingCanvasAnimId = requestAnimationFrame(render);

    initLandingCockpit();
  }

  // --- LIVE HERO DIRECT CONNECT COCKPIT (100% REAL FUNCTIONS) ---
  function initLandingCockpit() {
    const tabInstant = document.getElementById('btnCockpitTabInstant');
    const tabUnattended = document.getElementById('btnCockpitTabUnattended');
    const formInstant = document.getElementById('landingQuickConnectForm');
    const paneUnattended = document.getElementById('heroUnattendedPane');
    const inputRoom = document.getElementById('landingRoomInput');
    const inputPin = document.getElementById('landingPinInput');
    const btnDemo = document.getElementById('btnHeroDemoRoom');
    const btnTogglePin = document.getElementById('btnToggleHeroPin');
    const btnLoginJump = document.getElementById('btnHeroLoginJump');
    const pingReadout = document.getElementById('cockpitPingReadout');
    const relayStatusText = document.getElementById('heroRelayStatusText');

    // 1. Mode Tab Switching
    if (tabInstant && tabUnattended && formInstant && paneUnattended) {
      const cockpitSeg = tabInstant.closest('.seg');
      tabInstant.onclick = () => {
        tabInstant.classList.add('on');
        tabUnattended.classList.remove('on');
        formInstant.classList.remove('hidden');
        paneUnattended.classList.add('hidden');
        inputRoom?.focus();
        if (cockpitSeg) placeIndicator(cockpitSeg);
      };

      tabUnattended.onclick = () => {
        tabUnattended.classList.add('on');
        tabInstant.classList.remove('on');
        paneUnattended.classList.remove('hidden');
        formInstant.classList.add('hidden');
        if (cockpitSeg) placeIndicator(cockpitSeg);
      };

      if (cockpitSeg) {
        requestAnimationFrame(() => placeIndicator(cockpitSeg));
        setTimeout(() => placeIndicator(cockpitSeg), 80);
      }
    }

    // 2. Demo Room ID Auto-fill
    if (btnDemo && inputRoom) {
      btnDemo.onclick = () => {
        inputRoom.value = 'RD-8924';
        inputRoom.dispatchEvent(new Event('input', { bubbles: true }));
        inputPin?.focus();
        showToast(t('toast.demo_room_filled'), 'info');
      };
    }

    // 3. Show/Hide PIN Password Toggle
    if (btnTogglePin && inputPin) {
      btnTogglePin.onclick = () => {
        const eyeSvg = document.getElementById('heroEyeSvg');
        const txtEye = document.getElementById('txtHeroEye');
        if (inputPin.type === 'password') {
          inputPin.type = 'text';
          if (txtEye) txtEye.textContent = t('pin.hide') || 'Ẩn';
          else btnTogglePin.textContent = t('pin.hide') || 'Ẩn';
          if (eyeSvg) {
            eyeSvg.innerHTML = '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line>';
          }
        } else {
          inputPin.type = 'password';
          if (txtEye) txtEye.textContent = t('pin.show') || 'Hiện';
          else btnTogglePin.textContent = t('pin.show') || 'Hiện';
          if (eyeSvg) {
            eyeSvg.innerHTML = '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle>';
          }
        }
      };
    }

    // 4. Jump to Login
    if (btnLoginJump) {
      btnLoginJump.onclick = () => {
        document.getElementById('btnLandingStart')?.click();
      };
    }

    // 5. Jump Buttons in Hero Left Column
    const btnQuickJump = document.getElementById('btnLandingQuickJump');
    if (btnQuickJump && inputRoom) {
      btnQuickJump.onclick = () => {
        tabInstant?.click();
        inputRoom.focus();
        inputRoom.select();
      };
    }

    const btnDlJump = document.getElementById('btnLandingDownloadJump');
    if (btnDlJump) {
      btnDlJump.onclick = () => {
        const dl = document.getElementById('landingDownloads');
        if (dl) dl.scrollIntoView({ behavior: 'smooth' });
      };
    }

    // 6. REAL Live Relay Health & Latency Probe
    async function probeRelayLatency() {
      if (currentView !== 'landing') return;
      try {
        const t0 = performance.now();
        const res = await fetch('/api/health', { cache: 'no-store' });
        const t1 = performance.now();
        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (data && data.offline) {
            if (pingReadout) pingReadout.textContent = 'RTT: --';
            if (relayStatusText) relayStatusText.textContent = t('tunnel.offline') || 'Relay Tunnel: Offline';
            return;
          }
          const rtt = Math.max(0.8, (t1 - t0)).toFixed(1);
          if (pingReadout) {
            pingReadout.textContent = `RTT: ${rtt}ms`;
          }
          if (relayStatusText) {
            relayStatusText.textContent = t('tunnel.ready_rtt', { rtt }) || `Relay Tunnel: Ready (${rtt}ms)`;
          }
        } else {
          if (pingReadout) pingReadout.textContent = 'RTT: --';
          if (relayStatusText) relayStatusText.textContent = t('tunnel.offline') || 'Relay Tunnel: Offline';
        }
      } catch {
        if (pingReadout) pingReadout.textContent = 'RTT: --';
      }
    }

    // Initial probe and recurring probe every 3s
    probeRelayLatency();
    setInterval(probeRelayLatency, 3000);
  }

  function startLandingCanvas() {
    if (!landingCanvasInited) {
      initLandingCanvas();
    } else if (!landingCanvasAnimId) {
      landingCanvasAnimId = requestAnimationFrame(() => {
        if (currentView === 'landing' && landingCanvas) {
          initLandingCanvas();
        }
      });
    }
  }

  function stopLandingCanvas() {
    if (landingCanvasAnimId) {
      cancelAnimationFrame(landingCanvasAnimId);
      landingCanvasAnimId = null;
      landingCanvasInited = false;
    }
  }


  function syncRemoteStageOverlays() {
    const connOverlay = document.getElementById('canvasConnectingOverlay');
    const guardOverlay = document.getElementById('unconnectedScreenGuard');
    const awaitingSyncedStage = Boolean(
      isAwaitingReconnectLiveFrame ||
      isAwaitingInitialDisplaySync ||
      isAwaitingSyncedLiveFrame ||
      (isConnected && !remoteOverlaysHiddenAfterFrame)
    );
    const isActivelyConnecting = Boolean(
      ((!isConnected && (ws || isAutoReconnecting || isAwaitingRemoteRestart)) || awaitingSyncedStage) &&
      (currentRoom || lastSessionRoom)
    );
    if (isConnected && !awaitingSyncedStage) {
      connOverlay?.classList.add('hidden');
      guardOverlay?.classList.add('hidden');
    } else if (isActivelyConnecting) {
      guardOverlay?.classList.add('hidden');
      connOverlay?.classList.remove('hidden');
    } else {
      connOverlay?.classList.add('hidden');
      guardOverlay?.classList.remove('hidden');
    }
  }

  function updateRoStatus() {
    if (!roStatus) return;
    const roTl = document.getElementById('ro-tl');
    if (roTl) {
      roTl.style.display = (currentView === 'remote' && window.innerWidth > 767) ? '' : 'none';
    }
    if (currentView === 'landing') {
      roStatus.textContent = t('ro.landing');
    } else if (currentView === 'auth') {
      roStatus.textContent = t('ro.auth');
    } else if (currentView === 'dashboard') {
      roStatus.textContent = t('ro.dashboard');
    } else if (currentView === 'remote') {
      roStatus.textContent = isConnected
        ? `${currentRoom} // ${t('ro.connected')}`
        : (currentRoom ? `${currentRoom} // ${t('ro.connecting')}` : t('ro.disconnected'));
    } else if (currentView === 'files') {
      roStatus.textContent = isConnected ? `${currentRoom} // ${t('nav.files').toUpperCase()}` : t('ro.disconnected');
    } else if (currentView === 'terminal') {
      roStatus.textContent = isConnected ? `${currentRoom} // ${t('nav.terminal').toUpperCase()}` : t('ro.disconnected');
    } else if (currentView === 'tasks') {
      roStatus.textContent = isConnected ? `${currentRoom} // ${t('nav.tasks').toUpperCase()}` : t('ro.disconnected');
    } else if (currentView === 'audit') {
      roStatus.textContent = isConnected ? `${currentRoom} // ${t('nav.audit').toUpperCase()}` : t('nav.audit').toUpperCase();
    }

    if (roTr) {
      const showTr = isConnected && (currentView === 'remote' || currentView === 'terminal' || currentView === 'files' || currentView === 'tasks');
      roTr.style.display = showTr ? '' : 'none';
    }
  }

  function switchView(view, updateUrl = true) {
    currentView = view;
    document.body.classList.toggle('view-landing', view === 'landing');
    landingSection?.classList.add('hidden');
    authSection.classList.add('hidden');
    dashboardSection.classList.add('hidden');
    remoteSection.classList.add('hidden');
    terminalSection.classList.add('hidden');
    tasksSection.classList.add('hidden');
    filesSection.classList.add('hidden');
    auditSection.classList.add('hidden');

    if (view === 'remote') {
      document.body.classList.add('remote-active');
      const isMobileRemote = window.innerWidth <= 900 || (window.innerHeight <= 520 && window.innerWidth <= 1024);
      if (btnMobileImmersiveExit && isMobileRemote) {
        btnMobileImmersiveExit.classList.remove('hidden');
      } else if (btnMobileImmersiveExit) {
        btnMobileImmersiveExit.classList.add('hidden');
      }
    } else {
      document.body.classList.remove('remote-active');
      if (btnMobileImmersiveExit) btnMobileImmersiveExit.classList.add('hidden');
      if (mobileQuickKeysBar) mobileQuickKeysBar.classList.add('hidden');
      if (btnMobileQuickKeysToggle) btnMobileQuickKeysToggle.classList.remove('active');
    }

    mainNav.querySelectorAll('button').forEach(btn => {
      const isTarget = btn.dataset.view === view;
      btn.classList.toggle('on', isTarget);
      btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    });
    placeIndicator(mainNav);

    if (view === 'landing') {
      landingSection?.classList.remove('hidden');
      startLandingCanvas();
    } else {
      stopLandingCanvas();
      if (view === 'auth') {
        authSection.classList.remove('hidden');
        setTimeout(() => placeIndicator(authTabs), 30);
      } else if (view === 'dashboard') {
        dashboardSection.classList.remove('hidden');
        const fInp = document.getElementById('fleetSearchInput');
        if (fInp && (!activeFleetSearchQuery || !fleetSearchUserInteracted)) {
          fInp.value = '';
          activeFleetSearchQuery = '';
        }
        loadDeviceFleet();
      } else if (view === 'remote') {
        remoteSection.classList.remove('hidden');
        resetDeckIdle();
      } else if (view === 'files') {
        filesSection.classList.remove('hidden');
        if (isConnected) requestBrowsePath(remoteCurrentPath || '');
      } else if (view === 'terminal') {
        terminalSection.classList.remove('hidden');
        updateTerminalStatusBadge();
        setTimeout(() => terminalCmdInput?.focus(), 50);
      } else if (view === 'tasks') {
        tasksSection.classList.remove('hidden');
        if (isConnected) requestTelemetryAndTasks();
      } else if (view === 'audit') {
        auditSection.classList.remove('hidden');
        loadAuditLogs();
      }
    }

    updateRoStatus();
    if (view !== 'remote' && typeof releaseAllHeldRemoteInputs === 'function') {
      releaseAllHeldRemoteInputs(true);
    }
    syncRemoteStageOverlays();

    if (updateUrl) {
      syncUrlWithState(false);
    }
    if (typeof updateRemoteSessionTabs === 'function') {
      updateRemoteSessionTabs();
    }
  }

  // Navigation Click Handler
  mainNav.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const view = btn.dataset.view;
    if (view === 'landing') {
      switchView('landing', true);
      return;
    }
    if (view !== 'auth' && (!authToken || !currentUser)) {
      sessionStorage.setItem('meikova_relay_pending_route', view);
      switchView('auth', true);
      return;
    }
    switchView(view, true);
  });

  // Standalone PWA detection and styling sync
  function syncStandaloneMode() {
    const isStandalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
    if (isStandalone) {
      document.documentElement.classList.add('is-pwa-standalone');
      document.body.classList.add('is-pwa-standalone');
    }
  }
  syncStandaloneMode();

  // Nav placement sync: on mobile, attach #mainNav to document.body to prevent WebKit containing-block clipping
  function syncNavPlacement() {
    syncStandaloneMode();
    const isMobile = window.innerWidth <= 767;
    const nav = document.getElementById('mainNav');
    const topbar = document.querySelector('.topbar');
    if (btnMobileImmersiveExit && currentView === 'remote') {
      const isMobileRemote = window.innerWidth <= 900 || (window.innerHeight <= 520 && window.innerWidth <= 1024);
      btnMobileImmersiveExit.classList.toggle('hidden', !isMobileRemote);
    }
    if (!nav || !topbar) return;
    if (isMobile && nav.parentElement === topbar) {
      document.body.appendChild(nav);
    } else if (!isMobile && nav.parentElement === document.body) {
      const topbarRight = topbar.querySelector('.topbar-right');
      if (topbarRight) {
        topbar.insertBefore(nav, topbarRight);
      } else {
        topbar.appendChild(nav);
      }
    }
  }
  window.addEventListener('resize', syncNavPlacement);
  window.addEventListener('orientationchange', () => setTimeout(syncNavPlacement, 100));
  syncNavPlacement();

  // --- LANDING INTERACTIONS ---
  btnLandingStart?.addEventListener('click', () => {
    if (authToken && currentUser) {
      switchView('dashboard', true);
    } else {
      switchView('auth', true);
    }
  });

  btnNavLogin?.addEventListener('click', () => {
    switchView('auth', true);
  });

  brandLogo?.addEventListener('click', (e) => {
    e.preventDefault();
    switchView('landing', true);
  });

  btnLandingQuickJump?.addEventListener('click', () => {
    const qcSec = document.getElementById('landingQuickConnectSection');
    if (qcSec) {
      qcSec.scrollIntoView({ behavior: 'smooth' });
      landingRoomInput?.focus();
    } else {
      quickConnectModal?.classList.remove('hidden');
    }
  });

  btnLandingDownloadJump?.addEventListener('click', () => {
    const dlSec = document.getElementById('landingDownloads');
    dlSec?.scrollIntoView({ behavior: 'smooth' });
  });

  landingQuickConnectForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const room = landingRoomInput?.value.trim();
    const pin = landingPinInput?.value.trim() || '';
    if (!room) return;
    currentRoom = room;
    currentPin = pin;
    if (pin) sessionStorage.setItem('meikova_relay_pin_' + room, pin);
    startRemoteSession(defaultWsUrl, room, pin);
  });

  btnLandingDlExe?.addEventListener('click', downloadDesktopExe);
  btnLandingDlBat?.addEventListener('click', downloadHostInstaller);

  // Update PowerShell snippet with live origin
  const ps1CodeSnippet = document.getElementById('ps1CodeSnippet');
  if (ps1CodeSnippet) {
    const origin = window.location.origin;
    ps1CodeSnippet.textContent = `iwr -useb ${origin}/api/download/MeikovaRelayHost.exe -OutFile "$env:TEMP\\MeikovaRelayHost.exe"; Start-Process "$env:TEMP\\MeikovaRelayHost.exe"`;
  }

  btnLandingCopyPs1?.addEventListener('click', async () => {
    const code = document.getElementById('ps1CodeSnippet')?.textContent || '';
    if (code) {
      try {
        await navigator.clipboard.writeText(code);
        showToast(typeof t === 'function' ? t('landing.toast_copied') : 'Đã sao chép lệnh PowerShell vào clipboard!');
        btnLandingCopyPs1.classList.add('copied');
        const copyBtnText = document.getElementById('copyBtnText');
        const copySvgIcon = document.getElementById('copySvgIcon');
        if (copyBtnText) copyBtnText.textContent = typeof t === 'function' ? t('landing.dl_ps1_copied') : 'Đã chép!';
        if (copySvgIcon) copySvgIcon.innerHTML = '<polyline points="20 6 9 17 4 12"></polyline>';
        setTimeout(() => {
          btnLandingCopyPs1.classList.remove('copied');
          if (copyBtnText) copyBtnText.textContent = typeof t === 'function' ? t('landing.dl_ps1_copy') : 'Sao chép';
          if (copySvgIcon) copySvgIcon.innerHTML = '<rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>';
        }, 2000);
      } catch {
        showToast(t('toast.copy_failed'), 'error');
      }
    }
  });

  // Download Hub Platform Filter Switcher
  const dlPlatformSeg = document.getElementById('dlPlatformSeg');
  const dlPanes = {
    windows: document.getElementById('dlPaneWindows'),
    linux: document.getElementById('dlPaneLinux'),
    macos: document.getElementById('dlPaneMacos'),
    web: document.getElementById('dlPaneWeb')
  };

  dlPlatformSeg?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-dl-tab]');
    if (!btn) return;
    const tab = btn.dataset.dlTab;
    dlPlatformSeg.querySelectorAll('button').forEach(b => {
      const isTarget = b === btn;
      b.classList.toggle('on', isTarget);
      b.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    });
    placeIndicator(dlPlatformSeg);

    Object.entries(dlPanes).forEach(([k, pane]) => {
      if (pane) pane.classList.toggle('hidden', k !== tab);
    });
  });

  // Linux & macOS Snippets Origin Setup
  const linuxCodeSnippet = document.getElementById('linuxCodeSnippet');
  if (linuxCodeSnippet) {
    linuxCodeSnippet.textContent = `curl -sSL ${window.location.origin}/api/download/install-linux.sh | bash`;
  }
  const macosCodeSnippet = document.getElementById('macosCodeSnippet');
  if (macosCodeSnippet) {
    macosCodeSnippet.textContent = `curl -sSL ${window.location.origin}/api/download/install-macos.sh | bash`;
  }

  // Linux Copy Button
  const btnLandingCopyLinux = document.getElementById('btnLandingCopyLinux');
  btnLandingCopyLinux?.addEventListener('click', async () => {
    const code = linuxCodeSnippet?.textContent || '';
    if (code) {
      try {
        await navigator.clipboard.writeText(code);
        showToast(typeof t === 'function' ? t('landing.toast_copied') : 'Đã sao chép lệnh cài đặt Linux!');
        btnLandingCopyLinux.classList.add('copied');
        const copyLinuxBtnText = document.getElementById('copyLinuxBtnText');
        if (copyLinuxBtnText) copyLinuxBtnText.textContent = typeof t === 'function' ? t('landing.dl_ps1_copied') : 'Đã chép!';
        setTimeout(() => {
          btnLandingCopyLinux.classList.remove('copied');
          if (copyLinuxBtnText) copyLinuxBtnText.textContent = typeof t === 'function' ? t('landing.dl_linux_sh_copy') : 'Sao chép lệnh Linux';
        }, 2000);
      } catch {
        showToast(t('toast.copy_failed'), 'error');
      }
    }
  });

  // macOS Copy Button
  const btnLandingCopyMacos = document.getElementById('btnLandingCopyMacos');
  btnLandingCopyMacos?.addEventListener('click', async () => {
    const code = macosCodeSnippet?.textContent || '';
    if (code) {
      try {
        await navigator.clipboard.writeText(code);
        showToast(typeof t === 'function' ? t('landing.toast_copied') : 'Đã sao chép lệnh cài đặt macOS!');
        btnLandingCopyMacos.classList.add('copied');
        const copyMacosBtnText = document.getElementById('copyMacosBtnText');
        if (copyMacosBtnText) copyMacosBtnText.textContent = typeof t === 'function' ? t('landing.dl_ps1_copied') : 'Đã chép!';
        setTimeout(() => {
          btnLandingCopyMacos.classList.remove('copied');
          if (copyMacosBtnText) copyMacosBtnText.textContent = typeof t === 'function' ? t('landing.dl_macos_sh_copy') : 'Sao chép lệnh macOS';
        }, 2000);
      } catch {
        showToast(t('toast.copy_failed'), 'error');
      }
    }
  });

  // Direct Package Download Handlers
  document.getElementById('btnLandingDlLinuxDeb')?.addEventListener('click', () => {
    window.location.href = '/api/download/meikova-relay-host_amd64.deb';
  });
  document.getElementById('btnLandingDlLinuxTar')?.addEventListener('click', () => {
    window.location.href = '/api/download/meikova-relay-host-linux-x64.tar.gz';
  });
  document.getElementById('btnLandingDlMacosTar')?.addEventListener('click', () => {
    window.location.href = '/api/download/meikova-relay-host-macos.tar.gz';
  });
  document.getElementById('btnLandingDlLinuxUnit')?.addEventListener('click', () => {
    window.location.href = '/api/download/meikova-relay.service';
  });
  document.getElementById('btnLandingDlZip')?.addEventListener('click', () => {
    window.location.href = '/api/download/agent-package.zip';
  });
  document.getElementById('btnLandingDlMacosPlist')?.addEventListener('click', () => {
    window.location.href = '/api/download/com.meikova.relay.plist';
  });

  // --- AUTHENTICATION ---
  authTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    authTabs.querySelectorAll('button').forEach(b => b.classList.remove('on'));
    btn.classList.add('on');
    placeIndicator(authTabs);

    authMode = btn.dataset.authMode;
    const authBtnKey = authMode === 'login' ? 'auth.btn_login' : 'auth.btn_register';
    btnSubmitAuth.setAttribute('data-i18n', authBtnKey);
    btnSubmitAuth.textContent = t(authBtnKey);
    authError.classList.add('hidden');
  });

  authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    authError.classList.add('hidden');
    const username = authUsername.value.trim();
    const password = authPassword.value;

    const endpoint = authMode === 'login' ? '/api/auth/login' : '/api/auth/register';
    try {
      const res = await apiFetch(endpoint, 'POST', { username, password });
      if (res.success && res.token) {
        handleAuthSuccess(res);
      } else {
        authError.textContent = res.message || 'Thao tác không thành công';
        authError.classList.remove('hidden');
      }
    } catch (err) {
      authError.textContent = `Lỗi kết nối: ${err.message}`;
      authError.classList.remove('hidden');
    }
  });

  // --- SESSION ACTIVITY & INACTIVITY TIMEOUT ENGINE (SLIDING SESSION) ---
  let timeoutRemoteMin = parseInt(localStorage.getItem('meikova_relay_timeout_remote_min') || '15', 10);
  if (isNaN(timeoutRemoteMin) || timeoutRemoteMin < 1) timeoutRemoteMin = 15;

  let timeoutGlobalMin = parseInt(localStorage.getItem('meikova_relay_timeout_global_min') || '30', 10);
  if (isNaN(timeoutGlobalMin) || timeoutGlobalMin < 2) timeoutGlobalMin = 30;

  let lastRemoteActivity = Date.now();
  let lastGlobalActivity = Date.now();
  let lastTokenRefreshTime = Date.now();
  let isRefreshingToken = false;

  // 1. Sliding Token Refresh (Keep session alive during active usage & active remote sessions)
  async function refreshAuthToken() {
    if (!authToken || isRefreshingToken) return;
    isRefreshingToken = true;
    try {
      const res = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${authToken}`
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.token) {
          authToken = data.token;
          localStorage.setItem('meikova_relay_token', authToken);
          if (window.meikovaSync && typeof window.meikovaSync.setAuthToken === 'function') {
            window.meikovaSync.setAuthToken(authToken);
          }
          lastTokenRefreshTime = Date.now();
        }
      } else if (res.status === 401) {
        // NEVER kick an operator out of an active or reconnecting remote desktop session on a background refresh 401
        if (isConnected || isAutoReconnecting || isAwaitingRemoteRestart) {
          console.warn('[MeikovaRelay] Background token refresh returned 401 during active remote session — keeping remote session alive.');
          lastTokenRefreshTime = Date.now();
        } else {
          handleAutoLogout(window.t ? t('session.toast_global_logout', { min: timeoutGlobalMin }) : 'Phiên đăng nhập đã hết hạn');
        }
      }
    } catch (err) {
      console.warn('Sliding token refresh warning:', err);
    } finally {
      isRefreshingToken = false;
    }
  }

  // 2. Global Activity Tracker (Capture phase with 250ms throttle & zero synchronous storage I/O on input hot path)
  let _lastActivityPersistTs = 0;
  function recordUserActivity() {
    const now = Date.now();
    if (now - lastGlobalActivity < 250) return;
    lastGlobalActivity = now;
    if (isConnected || isAutoReconnecting || isAwaitingRemoteRestart) {
      lastRemoteActivity = now;
    }
    // Proactive sliding refresh: if user is active and it has been > 4 minutes since last refresh
    if (authToken && now - lastTokenRefreshTime > 4 * 60 * 1000) {
      refreshAuthToken();
    }
  }

  ['mousemove', 'mousedown', 'mouseup', 'click', 'contextmenu', 'keydown', 'keyup', 'wheel', 'touchstart', 'pointerdown', 'input'].forEach(evt => {
    window.addEventListener(evt, recordUserActivity, { passive: true, capture: true });
  });

  // 3. Automated Inactivity Watcher (Every 5 seconds)
  function checkSessionTimeouts() {
    const now = Date.now();
    const hasActiveOrRecoveringRemote = Boolean(isConnected || isAutoReconnecting || isAwaitingRemoteRestart);

    // While actively connected or recovering a remote session, continuously extend global session & auth token TTL
    if (hasActiveOrRecoveringRemote) {
      lastGlobalActivity = now;
      if (now - _lastActivityPersistTs > 60000) {
        _lastActivityPersistTs = now;
        try {
          const rawSess = sessionStorage.getItem('meikova_active_remote_session');
          if (rawSess) {
            const parsed = JSON.parse(rawSess);
            if (parsed && parsed.room) {
              parsed.savedAt = now;
              sessionStorage.setItem('meikova_active_remote_session', JSON.stringify(parsed));
            }
          }
        } catch (_) {}
      }
      if (authToken && now - lastTokenRefreshTime > 4 * 60 * 1000) {
        refreshAuthToken();
      }
    }

    // Condition A: Remote Session Idle (X minutes) — ONLY when connected, not reconnecting, and truly zero user input
    if (isConnected && !isAutoReconnecting && !isAwaitingRemoteRestart) {
      const elapsedRemoteMin = (now - lastRemoteActivity) / 60000;
      if (elapsedRemoteMin >= timeoutRemoteMin) {
        disconnect();
        switchView(authToken ? 'dashboard' : 'landing', true);
        showToast(
          (window.t ? t('session.toast_remote_disconnected', { min: timeoutRemoteMin }) : null) ||
          `Đã tự động ngắt kết nối máy trạm do không có thao tác trong ${timeoutRemoteMin} phút.`,
          'warning'
        );
      }
    }

    // Condition B: Global Inactivity Logout (Y minutes) — NEVER fires while a remote session is active or recovering
    if (authToken && !hasActiveOrRecoveringRemote) {
      const elapsedGlobalMin = (now - lastGlobalActivity) / 60000;
      if (elapsedGlobalMin >= timeoutGlobalMin) {
        handleAutoLogout(
          (window.t ? t('session.toast_global_logout', { min: timeoutGlobalMin }) : null) ||
          `Đã tự động đăng xuất tài khoản do không hoạt động trong ${timeoutGlobalMin} phút.`
        );
      }
    }
  }
  setInterval(checkSessionTimeouts, 5000);

  // 4. Auto Logout Handler
  function handleAutoLogout(reasonMsg) {
    if (authToken) {
      try {
        fetch('/api/auth/logout', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${authToken}` }
        }).catch(() => {});
      } catch {}
    }
    disconnect();
    authToken = null;
    if (window.meikovaSync) window.meikovaSync.setAuthToken(null);
    currentUser = null;
    localStorage.removeItem('meikova_relay_token');
    renderUserBadge();
    switchView('auth', true);
    if (reasonMsg) {
      showToast(reasonMsg, 'info');
    }
  }

  // 5. Logout Button
  btnLogout.addEventListener('click', () => {
    handleAutoLogout();
    switchView('landing', true);
  });

  // 6. Session Configuration Modal Controls
  const btnOpenSessionConfig = document.getElementById('btnOpenSessionConfig');
  const sessionConfigModal = document.getElementById('sessionConfigModal');
  const sessionConfigForm = document.getElementById('sessionConfigForm');
  const btnCancelSessionCfg = document.getElementById('btnCancelSessionCfg');
  const cfgTimeoutRemote = document.getElementById('cfgTimeoutRemote');
  const cfgTimeoutGlobal = document.getElementById('cfgTimeoutGlobal');

  // --- UI ZOOM / SCALING CONTROLLER ---
  let currentUiZoom = 1.0;
  function applyUiZoom(scale, persist = true) {
    const clamped = Math.round(Math.min(1.5, Math.max(0.4, scale)) * 100) / 100;
    currentUiZoom = clamped;
    if (clamped === 1.0) {
      document.documentElement.style.zoom = '';
    } else {
      document.documentElement.style.zoom = String(clamped);
    }
    const display = document.getElementById('uiZoomLevelDisplay');
    if (display) {
      display.textContent = `${Math.round(clamped * 100)}%`;
    }
    document.querySelectorAll('.js-zoom-preset').forEach((btn) => {
      const z = parseFloat(btn.getAttribute('data-zoom'));
      if (Math.abs(z - clamped) < 0.02) {
        btn.classList.add('btn-active');
      } else {
        btn.classList.remove('btn-active');
      }
    });
    if (persist) {
      try {
        localStorage.setItem('meikova_ui_zoom', String(clamped));
      } catch (err) {}
    }
  }

  function initUiZoom() {
    try {
      const saved = parseFloat(localStorage.getItem('meikova_ui_zoom') || '1.0');
      if (!isNaN(saved) && saved >= 0.4 && saved <= 1.5) {
        applyUiZoom(saved, false);
      }
    } catch (e) {}

    const btnZoomIn = document.getElementById('btnUiZoomIn');
    const btnZoomOut = document.getElementById('btnUiZoomOut');
    const btnZoomReset = document.getElementById('btnUiZoomReset');

    btnZoomIn?.addEventListener('click', () => applyUiZoom(currentUiZoom + 0.05));
    btnZoomOut?.addEventListener('click', () => applyUiZoom(currentUiZoom - 0.05));
    btnZoomReset?.addEventListener('click', () => applyUiZoom(1.0));

    document.querySelectorAll('.js-zoom-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetZoom = parseFloat(btn.getAttribute('data-zoom'));
        if (!isNaN(targetZoom)) applyUiZoom(targetZoom);
      });
    });

    window.addEventListener('keydown', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      if (document.activeElement && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA')) {
        return;
      }
      if (typeof isConnected === 'boolean' && isConnected && document.activeElement?.id === 'remoteCanvas') {
        return;
      }
      if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        applyUiZoom(currentUiZoom + 0.05);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        applyUiZoom(currentUiZoom - 0.05);
      } else if (e.key === '0') {
        e.preventDefault();
        applyUiZoom(1.0);
      }
    });
  }
  initUiZoom();

  function openSettingsModal() {
    if (cfgTimeoutRemote && cfgTimeoutGlobal) {
      cfgTimeoutRemote.value = timeoutRemoteMin;
      cfgTimeoutGlobal.value = timeoutGlobalMin;
    }
    const cfgEnableToasts = document.getElementById('cfgEnableToasts');
    if (cfgEnableToasts) {
      cfgEnableToasts.checked = localStorage.getItem('meikova_toast_enabled') !== 'false';
    }
    const display = document.getElementById('uiZoomLevelDisplay');
    if (display) {
      display.textContent = `${Math.round(currentUiZoom * 100)}%`;
    }
    if (window.MeikovaI18n && typeof window.MeikovaI18n.applyTranslations === 'function' && sessionConfigModal) {
      window.MeikovaI18n.applyTranslations(sessionConfigModal);
    }
    sessionConfigModal?.classList.remove('hidden');
  }

  const btnDeckOpenSettings = document.getElementById('btnDeckOpenSettings');
  if (btnDeckOpenSettings) {
    btnDeckOpenSettings.addEventListener('click', () => {
      snippetsMenuDropdown?.classList.add('hidden');
      btnSnippetsMenu?.classList.remove('btn-active');
      openSettingsModal();
    });
  }

  if (btnOpenSessionConfig && sessionConfigModal && cfgTimeoutRemote && cfgTimeoutGlobal) {
    btnOpenSessionConfig.addEventListener('click', () => {
      openSettingsModal();
    });

    btnCancelSessionCfg?.addEventListener('click', () => {
      sessionConfigModal.classList.add('hidden');
    });
    document.getElementById('btnCancelSessionCfgIcon')?.addEventListener('click', () => {
      sessionConfigModal.classList.add('hidden');
    });

    sessionConfigModal.addEventListener('click', (e) => {
      if (e.target === sessionConfigModal) {
        sessionConfigModal.classList.add('hidden');
      }
    });

    sessionConfigForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const x = parseInt(cfgTimeoutRemote.value, 10);
      const y = parseInt(cfgTimeoutGlobal.value, 10);
      if (isNaN(x) || x < 1) {
        showToast(t('toast.min_time_x'), 'warning');
        return;
      }
      if (isNaN(y) || y < 2) {
        showToast(t('toast.min_time_y'), 'warning');
        return;
      }
      timeoutRemoteMin = x;
      timeoutGlobalMin = y;
      localStorage.setItem('meikova_relay_timeout_remote_min', String(x));
      localStorage.setItem('meikova_relay_timeout_global_min', String(y));

      const cfgEnableToasts = document.getElementById('cfgEnableToasts');
      const isToastChecked = cfgEnableToasts ? cfgEnableToasts.checked : true;
      localStorage.setItem('meikova_toast_enabled', isToastChecked ? 'true' : 'false');

      sessionConfigModal.classList.add('hidden');
      showToast(
        (window.t ? t('session.toast_saved', { x, y }) : null) ||
        `Đã lưu cài đặt hệ thống (Toasts: ${isToastChecked ? 'Bật' : 'Tắt'})`,
        'success'
      );
    });
  }

  // --- DASHBOARD FLEET ---
  let currentDeviceList = [];
  const btnDownloadExe = document.getElementById('btnDownloadExe');
  const btnDownloadHost = document.getElementById('btnDownloadHost');
  const btnOpenAddModal = document.getElementById('btnOpenAddModal');
  const addDeviceModal = document.getElementById('addDeviceModal');
  const btnCloseAddModal = document.getElementById('btnCloseAddModal');
  const osTabs = document.getElementById('osTabs');
  const osPanelWin = document.getElementById('osPanelWin');
  const osPanelMac = document.getElementById('osPanelMac');
  const osPanelLinux = document.getElementById('osPanelLinux');
  const btnDownloadMac = document.getElementById('btnDownloadMac');
  const btnDownloadLinux = document.getElementById('btnDownloadLinux');
  const modalBtnDownloadExe = document.getElementById('modalBtnDownloadExe');
  const modalBtnDownloadBat = document.getElementById('modalBtnDownloadBat');
  const modalBtnDownloadMacSh = document.getElementById('modalBtnDownloadMacSh');
  const modalBtnDownloadLinuxSh = document.getElementById('modalBtnDownloadLinuxSh');
  const cmdWinText = document.getElementById('cmdWinText');
  const cmdMacText = document.getElementById('cmdMacText');
  const cmdLinuxText = document.getElementById('cmdLinuxText');
  const btnCopyWinCmd = document.getElementById('btnCopyWinCmd');
  const btnCopyMacCmd = document.getElementById('btnCopyMacCmd');
  const btnCopyLinuxCmd = document.getElementById('btnCopyLinuxCmd');

  function buildHostDownloadUrl(endpoint = 'setup.bat', options = null) {
    let opts = {};
    let baseUrl = null;
    if (typeof options === 'string') {
      baseUrl = options;
    } else if (options && typeof options === 'object') {
      opts = options;
      baseUrl = opts.baseUrl || opts.origin || null;
    }

    const origin = baseUrl || window.location.origin;
    const accountName = opts.account || (currentUser ? (currentUser.username || currentUser.email || 'User') : 'User');
    const userId = opts.userId !== undefined ? opts.userId : (currentUser ? (currentUser.id || currentUser.userId || '') : '');
    const relayWs = opts.relay || defaultWsUrl || origin.replace(/^http/, 'ws');

    const params = new URLSearchParams({
      account: accountName,
      userId: userId,
      relay: relayWs
    });

    const isAdv = opts.advanced !== undefined ? Boolean(opts.advanced) :
      (opts.useAdvanced !== undefined ? Boolean(opts.useAdvanced) :
        Boolean(document.getElementById('swDownloadAdvanced')?.checked));

    if (isAdv) {
      params.set('advanced', '1');
    }

    const getVal = (optKey, domId) => {
      if (opts[optKey] !== undefined && opts[optKey] !== null) return String(opts[optKey]);
      const el = document.getElementById(domId);
      return el && el.value ? el.value.trim() : '';
    };

    const getBool = (optKey, domId) => {
      if (opts[optKey] !== undefined && opts[optKey] !== null) return opts[optKey] ? '1' : '0';
      const el = document.getElementById(domId);
      if (!el) return null;
      return el.checked ? '1' : '0';
    };

    const room = opts.room || opts.roomId || opts.room_id || getVal('room', 'dlAdvRoomId');
    if (room) params.set('room', room);

    const pin = opts.pin || getVal('pin', 'dlAdvPin');
    if (pin) params.set('pin', pin);

    const name = opts.name || opts.deviceName || opts.device_name || getVal('name', 'dlAdvDeviceName');
    if (name) params.set('name', name);

    if (opts.host) params.set('host', opts.host);
    if (opts.port) params.set('port', opts.port);
    if (opts.token) params.set('token', opts.token);

    const preset = opts.preset || getVal('preset', 'dlAdvPreset') || getVal('quality', 'dlAdvQuality');
    if (preset) params.set('preset', preset);

    const resolution = opts.resolution || getVal('resolution', 'dlAdvResolution');
    if (resolution) params.set('resolution', resolution);

    const permPin = opts.permPin || opts.perm_pin || getVal('permPin', 'dlAdvPermPin');
    if (permPin) params.set('permPin', permPin);

    const fps = opts.fps !== undefined ? opts.fps : (opts.fpsLimit !== undefined ? opts.fpsLimit : (opts.fps_limit !== undefined ? opts.fps_limit : getVal('fps', 'dlAdvFpsLimit')));
    if (fps !== undefined && fps !== '') params.set('fps', fps);

    const uncapped = opts.uncapped !== undefined ? (opts.uncapped ? '1' : '0') :
      (opts.uncappedFps !== undefined ? (opts.uncappedFps ? '1' : '0') :
        (opts.uncapped_fps !== undefined ? (opts.uncapped_fps ? '1' : '0') :
          (fps !== undefined && fps !== '' ? ((parseInt(fps, 10) || 0) <= 0 ? '1' : '0') : null)));
    if (isAdv && uncapped !== null) params.set('uncapped', uncapped);

    const quality = opts.quality || getVal('quality', 'dlAdvQuality');
    if (quality) params.set('quality', quality);

    const streamMode = opts.streamMode || opts.stream_mode || getVal('streamMode', 'dlAdvStreamMode');
    if (streamMode) params.set('streamMode', streamMode);

    if (opts.codec) params.set('codec', opts.codec);

    const keepAwake = opts.keepAwake !== undefined ? (opts.keepAwake ? '1' : '0') :
      (opts.antiSleep !== undefined ? (opts.antiSleep ? '1' : '0') :
        (opts.keep_awake !== undefined ? (opts.keep_awake ? '1' : '0') : getBool('keepAwake', 'dlAdvAntiSleep')));
    if (keepAwake !== null) params.set('keepAwake', keepAwake);

    // Admin is strictly 0 (disabled) by default.
    // Only 1 if advanced mode is active AND dlAdvAdmin is explicitly checked.
    const admin = opts.admin !== undefined ? (opts.admin ? '1' : '0') :
      (opts.requireAdmin !== undefined ? (opts.requireAdmin ? '1' : '0') :
        (opts.admin_elevated !== undefined ? (opts.admin_elevated ? '1' : '0') :
          (isAdv && getBool('admin', 'dlAdvAdmin') === '1' ? '1' : '0')));
    params.set('admin', admin || '0');

    // Service mode is strictly 0 (disabled) by default.
    // Only 1 if advanced mode is active AND dlAdvService is explicitly checked.
    const service = opts.service !== undefined ? (opts.service ? '1' : '0') :
      (opts.serviceMode !== undefined ? (opts.serviceMode ? '1' : '0') :
        (opts.run_as_service !== undefined ? (opts.run_as_service ? '1' : '0') :
          (isAdv && getBool('service', 'dlAdvService') === '1' ? '1' : '0')));
    params.set('service', service || '0');

    const autostart = opts.autostart !== undefined ? (opts.autostart ? '1' : '0') : getBool('autostart', 'dlAdvAutostart');
    if (autostart !== null) params.set('autostart', autostart);

    const stealth = opts.stealth !== undefined ? (opts.stealth ? '1' : '0') :
      (opts.stealthMode !== undefined ? (opts.stealthMode ? '1' : '0') :
        (opts.stealth_mode !== undefined ? (opts.stealth_mode ? '1' : '0') : getBool('stealth', 'dlAdvStealth')));
    if (stealth !== null) params.set('stealth', stealth);

    const autoWakeup = opts.autoWakeup !== undefined ? (opts.autoWakeup ? '1' : '0') :
      (opts.auto_wakeup !== undefined ? (opts.auto_wakeup ? '1' : '0') : getBool('autoWakeup', 'dlAdvAutoWakeup'));
    if (autoWakeup !== null) params.set('autoWakeup', autoWakeup);

    const autoWakeupTime = opts.autoWakeupTime || opts.auto_wakeup_time || getVal('autoWakeupTime', 'dlAdvWakeTime');
    if (autoWakeupTime) params.set('autoWakeupTime', autoWakeupTime);

    const blockInput = opts.blockInput !== undefined ? (opts.blockInput ? '1' : '0') :
      (opts.block_input !== undefined ? (opts.block_input ? '1' : '0') : getBool('blockInput', 'dlAdvBlockInput'));
    if (blockInput !== null) params.set('blockInput', blockInput);

    const curtain = opts.curtain !== undefined ? (opts.curtain ? '1' : '0') :
      (opts.privacyCurtain !== undefined ? (opts.privacyCurtain ? '1' : '0') :
        (opts.privacy_curtain !== undefined ? (opts.privacy_curtain ? '1' : '0') : getBool('curtain', 'dlAdvCurtain')));
    if (curtain !== null) params.set('curtain', curtain);

    const autoLockDisconnect = opts.autoLockDisconnect !== undefined ? (opts.autoLockDisconnect ? '1' : '0') :
      (opts.autoLock !== undefined ? (opts.autoLock ? '1' : '0') :
        (opts.auto_lock_on_disconnect !== undefined ? (opts.auto_lock_on_disconnect ? '1' : '0') : getBool('autoLockDisconnect', 'dlAdvAutoLock')));
    if (autoLockDisconnect !== null) params.set('autoLockDisconnect', autoLockDisconnect);

    const idleFpsSaver = opts.idleFpsSaver !== undefined ? (opts.idleFpsSaver ? '1' : '0') :
      (opts.idleSaver !== undefined ? (opts.idleSaver ? '1' : '0') :
        (opts.idle_fps_saver !== undefined ? (opts.idle_fps_saver ? '1' : '0') : getBool('idleFpsSaver', 'dlAdvIdleSaver')));
    if (idleFpsSaver !== null) params.set('idleFpsSaver', idleFpsSaver);

    const dpiAware = opts.dpiAware !== undefined ? (opts.dpiAware ? '1' : '0') :
      (opts.dpi_aware !== undefined ? (opts.dpi_aware ? '1' : '0') : getBool('dpiAware', 'dlAdvDpiAware'));
    if (dpiAware !== null) params.set('dpiAware', dpiAware);

    const autoUpdate = opts.autoUpdate !== undefined ? (opts.autoUpdate ? '1' : '0') :
      (opts.auto_update !== undefined ? (opts.auto_update ? '1' : '0') : getBool('autoUpdate', 'dlAdvAutoUpdate'));
    if (autoUpdate !== null) params.set('autoUpdate', autoUpdate);

    const virtualAudio = opts.virtualAudio !== undefined ? (opts.virtualAudio ? '1' : '0') :
      (opts.virtual_audio !== undefined ? (opts.virtual_audio ? '1' : '0') : getBool('virtualAudio', 'dlAdvVirtualAudio'));
    if (virtualAudio !== null) params.set('virtualAudio', virtualAudio);

    const imageClipboard = opts.imageClipboard !== undefined ? (opts.imageClipboard ? '1' : '0') :
      (opts.image_clipboard !== undefined ? (opts.image_clipboard ? '1' : '0') : getBool('imageClipboard', 'dlAdvImageClipboard'));
    if (imageClipboard !== null) params.set('imageClipboard', imageClipboard);

    const networkQos = opts.networkQos !== undefined ? (opts.networkQos ? '1' : '0') :
      (opts.network_qos !== undefined ? (opts.network_qos ? '1' : '0') : getBool('networkQos', 'dlAdvNetworkQos'));
    if (networkQos !== null) params.set('networkQos', networkQos);

    return `${origin}/api/download/${endpoint}?${params.toString()}`;
  }

  function downloadDesktopExe() {
    window.location.href = '/api/download/MeikovaRelayHost.exe';
  }
  function downloadHostInstaller() {
    window.location.href = buildHostDownloadUrl('setup.bat');
  }
  function downloadMacScript() {
    window.location.href = buildHostDownloadUrl('setup-macos.sh');
  }
  function downloadLinuxScript() {
    window.location.href = buildHostDownloadUrl('setup-linux.sh');
  }

  function getInstallCommands(baseUrl = null) {
    const origin = baseUrl || window.location.origin;
    const batUrl = buildHostDownloadUrl('setup.bat', origin);
    const macUrl = buildHostDownloadUrl('setup-macos.sh', origin);
    const linuxUrl = buildHostDownloadUrl('setup-linux.sh', origin);
    return {
      win: `powershell -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Set-Variable p (Get-ItemProperty 'Registry::HKEY_USERS\\S-1-5-21-*\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -EA 0 | Where-Object ProxyEnable -eq 1 | Where-Object ProxyServer | Select-Object -ExpandProperty ProxyServer -First 1); if (Get-Variable -ValueOnly p) { Set-Variable p ((((Get-Variable -ValueOnly p).Split(';') -notmatch '^(socks|ftp)=') | Select-Object -Last 1) -replace '^[a-z]+='); [Net.WebRequest]::DefaultWebProxy = New-Object Net.WebProxy((Get-Variable -ValueOnly p)); [Net.WebRequest]::DefaultWebProxy.Credentials = [Net.CredentialCache]::DefaultNetworkCredentials }; (New-Object Net.WebClient).DownloadFile('${batUrl}', 'setup.bat'); .\\setup.bat"`,
      mac: `curl -sSL "${macUrl}" | bash`,
      linux: `curl -sSL "${linuxUrl}" | bash`
    };
  }

  function updateInstallModalContent() {
    const cmds = getInstallCommands();
    if (cmdWinText) cmdWinText.textContent = cmds.win;
    if (cmdMacText) cmdMacText.textContent = cmds.mac;
    if (cmdLinuxText) cmdLinuxText.textContent = cmds.linux;
  }

  function copyTextToClipboard(text, btn) {
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      const orig = btn.textContent;
      btn.textContent = 'Copied!';
      btn.style.color = 'var(--accent)';
      setTimeout(() => {
        btn.textContent = orig;
        btn.style.color = '';
      }, 2000);
    }).catch(() => {
      showToast(t('toast.copy_failed'), 'error');
    });
  }

  osTabs?.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    osTabs.querySelectorAll('button').forEach(b => b.classList.remove('on'));
    btn.classList.add('on');
    placeIndicator(osTabs);
    const os = btn.dataset.os;
    osPanelWin?.classList.toggle('hidden', os !== 'win');
    osPanelMac?.classList.toggle('hidden', os !== 'mac');
    osPanelLinux?.classList.toggle('hidden', os !== 'linux');
  });

  btnOpenAddModal?.addEventListener('click', () => {
    updateInstallModalContent();
    addDeviceModal?.classList.remove('hidden');
    setTimeout(() => placeIndicator(osTabs), 50);
  });
  btnCloseAddModal?.addEventListener('click', () => {
    addDeviceModal?.classList.add('hidden');
  });
  document.getElementById('btnCloseAddModalIcon')?.addEventListener('click', () => {
    addDeviceModal?.classList.add('hidden');
  });
  addDeviceModal?.addEventListener('click', (e) => {
    if (e.target === addDeviceModal) addDeviceModal.classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && addDeviceModal && !addDeviceModal.classList.contains('hidden')) {
      addDeviceModal.classList.add('hidden');
    }
  });
  btnDownloadMac?.addEventListener('click', () => {
    updateInstallModalContent();
    addDeviceModal?.classList.remove('hidden');
    osTabs?.querySelector('[data-os="mac"]')?.click();
  });
  btnDownloadLinux?.addEventListener('click', () => {
    updateInstallModalContent();
    addDeviceModal?.classList.remove('hidden');
    osTabs?.querySelector('[data-os="linux"]')?.click();
  });

  modalBtnDownloadExe?.addEventListener('click', downloadDesktopExe);
  modalBtnDownloadBat?.addEventListener('click', downloadHostInstaller);
  modalBtnDownloadMacSh?.addEventListener('click', downloadMacScript);
  modalBtnDownloadLinuxSh?.addEventListener('click', downloadLinuxScript);

  btnCopyWinCmd?.addEventListener('click', () => copyTextToClipboard(cmdWinText.textContent, btnCopyWinCmd));
  btnCopyMacCmd?.addEventListener('click', () => copyTextToClipboard(cmdMacText.textContent, btnCopyMacCmd));
  btnCopyLinuxCmd?.addEventListener('click', () => copyTextToClipboard(cmdLinuxText.textContent, btnCopyLinuxCmd));

  btnDownloadExe?.addEventListener('click', downloadDesktopExe);
  btnDownloadHost?.addEventListener('click', downloadHostInstaller);

  async function loadDeviceFleet(silent = false) {
    if (!silent) {
      deviceGrid.innerHTML = `<p class="mono-font" data-i18n="dashboard.loading" style="color: var(--text-faint); padding: 20px;">${t('dashboard.loading')}</p>`;
    }
    try {
      const data = await apiFetch('/api/devices');
      if (data.success && data.devices) {
        currentDeviceList = data.devices;
        renderDeviceGrid(currentDeviceList);
      }
    } catch {
      if (!silent) {
        deviceGrid.innerHTML = `<p class="mono-font" data-i18n="dashboard.load_error" style="color: #EF4444; padding: 20px;">${t('dashboard.load_error')}</p>`;
      }
    }
  }

  // Auto-refresh fleet every 4s to detect newly connected hosts instantly
  setInterval(() => {
    if (currentView === 'dashboard' && authToken && currentUser) {
      loadDeviceFleet(true);
    }
  }, 4000);

  function getOsSvg(osInfo) {
    const os = (osInfo || '').toLowerCase();
    if (os.includes('win')) {
      return '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M0 3.449L9.75 2.1v9.451H0m10.949-9.602L24 0v11.4H10.949M0 12.6h9.75v9.451L0 20.699M10.949 12.6H24V24l-13.051-1.802"/></svg>';
    }
    if (os.includes('linux') || os.includes('ubuntu') || os.includes('debian')) {
      return '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 8v8m-4-4h8"/></svg>';
    }
    if (os.includes('mac') || os.includes('darwin') || os.includes('apple')) {
      return '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.84c.66-.8 1.11-1.92.99-3.04-.96.04-2.12.64-2.8 1.44-.61.71-1.15 1.85-1 2.95 1.07.08 2.16-.55 2.81-1.35z"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
  }

  const resSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
  const roomSvg = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';


  // --- MULTI-CLIENT SESSION MANAGEMENT & LIVE FLEET SESSIONS ---
  let currentManagingRoomId = null;
  let mySessionId = null;
  let roomSessions = [];

  const modalSessionManager = document.getElementById('modalSessionManager');
  const btnCloseSessionManager = document.getElementById('btnCloseSessionManager');
  const btnRefreshSessions = document.getElementById('btnRefreshSessions');
  const btnOpenTimeoutFromSessions = document.getElementById('btnOpenTimeoutFromSessions');

  btnCloseSessionManager?.addEventListener('click', () => {
    modalSessionManager?.classList.add('hidden');
  });

  modalSessionManager?.addEventListener('click', (e) => {
    if (e.target === modalSessionManager) {
      modalSessionManager.classList.add('hidden');
    }
  });

  btnRefreshSessions?.addEventListener('click', () => {
    refreshSessionManagerList();
  });

  btnOpenTimeoutFromSessions?.addEventListener('click', () => {
    modalSessionManager?.classList.add('hidden');
    if (cfgTimeoutRemote && cfgTimeoutGlobal) {
      cfgTimeoutRemote.value = timeoutRemoteMin;
      cfgTimeoutGlobal.value = timeoutGlobalMin;
    }
    sessionConfigModal?.classList.remove('hidden');
  });

  async function openSessionManagerModal(roomId, deviceName) {
    currentManagingRoomId = roomId || currentRoom || currentRoomId;
    const titleEl = document.getElementById('modalSessionManagerTitle');
    const subEl = document.getElementById('sessionManagerSubtitle');
    if (titleEl) titleEl.textContent = t('session_mgr.title', { name: deviceName || currentManagingRoomId });
    if (subEl) subEl.textContent = t('session_mgr.subtitle', { room: currentManagingRoomId });

    modalSessionManager?.classList.remove('hidden');
    await refreshSessionManagerList();
  }

  function formatTimeAgo(timestamp) {
    if (!timestamp) return t('session_mgr.just_now') || 'Just now';
    const sec = Math.max(1, Math.floor((Date.now() - timestamp) / 1000));
    if (sec < 60) return t('session_mgr.sec_ago', { sec });
    const min = Math.floor(sec / 60);
    if (min < 60) return t('session_mgr.min_ago', { min });
    const hrs = Math.floor(min / 60);
    return t('session_mgr.hr_min_ago', { hrs, min: min % 60 });
  }

  async function refreshSessionManagerList() {
    const listEl = document.getElementById('sessionManagerList');
    const footerCount = document.getElementById('sessionManagerFooterCount');
    if (!listEl) return;

    listEl.innerHTML = `<div style="text-align:center; padding:24px; color:var(--text-muted);" class="mono-font">Đang tải danh sách phiên trực tiếp...</div>`;

    try {
      if (ws && ws.readyState === WebSocket.OPEN && (currentRoom === currentManagingRoomId || currentRoomId === currentManagingRoomId)) {
        ws.send(JSON.stringify({ type: 'get_sessions' }));
        ws.send(JSON.stringify({ type: 'clipboard_pull' }));
      }

      const res = await apiFetch(`/api/rooms/${currentManagingRoomId}/sessions`, 'GET');
      if (res && res.success) {
        roomSessions = res.sessions || [];
      }
      renderSessionManagerList(roomSessions);
    } catch (err) {
      listEl.innerHTML = `<div style="text-align:center; padding:20px; color:#ef4444;" class="mono-font">Lỗi khi tải danh sách phiên: ${escapeHtml(err.message)}</div>`;
    }
  }

  function renderSessionManagerList(sessions) {
    const listEl = document.getElementById('sessionManagerList');
    const footerCount = document.getElementById('sessionManagerFooterCount');
    if (!listEl) return;
    if (footerCount) footerCount.textContent = t('session_mgr.active_count', { count: (sessions || []).length });

    if (!sessions || sessions.length === 0) {
      listEl.innerHTML = `
        <div style="text-align:center; padding:32px; background:var(--ink-1); border:1px dashed var(--line); border-radius:var(--radius);">
          <p class="brand-font" style="margin:0 0 6px 0; color:var(--text); font-size:0.95rem;">Chưa có phiên kết nối nào</p>
          <p class="mono-font" style="margin:0; font-size:0.72rem; color:var(--text-faint);">Máy trạm hiện không có ai remote hoặc đang chờ kết nối.</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = sessions.map(sess => {
      const isSelf = !!sess.isSelf || (sess.id && sess.id === mySessionId) || (sess.machineId && myMachineId && sess.machineId === myMachineId);
      const connTime = formatTimeAgo(sess.connectedAt);
      return `
        <div class="session-card" style="display:flex; align-items:center; justify-content:space-between; padding:12px 14px; background:var(--ink-1); border:1px solid ${isSelf ? 'rgba(34,197,94,0.3)' : 'var(--line)'}; border-radius:var(--radius); gap:12px;">
          <div style="display:flex; align-items:center; gap:10px; flex:1; min-width:0;">
            <div style="width:36px; height:36px; border-radius:50%; background:${isSelf ? 'rgba(34,197,94,0.1)' : 'rgba(131, 232, 172,0.1)'}; border:1px solid ${isSelf ? 'rgba(34,197,94,0.3)' : 'rgba(131, 232, 172,0.3)'}; color:${isSelf ? 'var(--accent)' : '#83e8ac'}; display:flex; align-items:center; justify-content:center; flex-shrink:0;">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
            </div>
            <div style="min-width:0; flex:1;">
              <div style="display:flex; align-items:center; gap:6px;">
                <strong style="font-size:0.85rem; color:var(--text); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(sess.username || 'Khách (Ẩn danh)')}</strong>
                ${isSelf ? `<span class="spec-chip mono-font" style="background:rgba(34,197,94,0.15); color:var(--accent); font-size:0.62rem; padding:1px 6px;">BẠN</span>` : `<span class="spec-chip mono-font" style="background:rgba(131, 232, 172,0.12); color:#83e8ac; font-size:0.62rem; padding:1px 6px;">KHÁCH</span>`}
              </div>
              <div class="mono-font" style="font-size:0.68rem; color:var(--text-muted); display:flex; gap:8px; margin-top:3px; flex-wrap:wrap;">
                <span>IP: ${escapeHtml(sess.clientIp || '127.0.0.1')}</span>
                <span>•</span>
                <span>${escapeHtml(sess.clientDevice || 'Trình duyệt Web')}</span>
                <span>•</span>
                <span>${connTime}</span>
              </div>
            </div>
          </div>
          ${!isSelf ? `
            <button type="button" class="btn-kill-session btn-pill" data-session-id="${sess.id}" data-user="${escapeHtml(sess.username || 'Khách')}" style="border-color:rgba(239,68,68,0.4); color:#ef4444; background:rgba(239,68,68,0.08); font-weight:600; padding:5px 12px; font-size:0.72rem; flex-shrink:0;" onmouseenter="this.style.background='rgba(239,68,68,0.2)';" onmouseleave="this.style.background='rgba(239,68,68,0.08)';">
              <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" style="margin-right:4px;"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
              <span>${t('session_mgr.btn_disconnect')}</span>
            </button>
          ` : `
            <span class="mono-font" style="font-size:0.68rem; color:var(--text-faint); padding: 4px 6px;">Phiên của bạn</span>
          `}
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('.btn-kill-session').forEach(btn => {
      btn.addEventListener('click', async () => {
        const sessId = btn.dataset.sessionId;
        const uName = btn.dataset.user;
        const confirmed = await showConfirmModal({
          title: t('dialog.confirm_title') || 'Ngắt phiên điều khiển',
          message: t('session_mgr.confirm_kill', { user: uName }),
          confirmText: t('dialog.btn_kill') || 'Ngắt phiên',
          cancelText: t('dialog.btn_cancel') || 'Hủy',
          danger: true
        });
        if (!confirmed) return;

        btn.disabled = true;
        btn.textContent = t('session_mgr.disconnecting');

        try {
          if (ws && ws.readyState === WebSocket.OPEN && (currentRoom === currentManagingRoomId || currentRoomId === currentManagingRoomId)) {
            ws.send(JSON.stringify({ type: 'kill_session', session_id: sessId }));
          }

          const res = await apiFetch('/api/sessions/kill', 'POST', {
            roomId: currentManagingRoomId,
            sessionId: sessId
          });

          if (res && res.success) {
            showToast(t('toast.session_killed_user', { user: uName }), 'success');
            await refreshSessionManagerList();
            loadDeviceFleet(true);
          } else {
            showToast(t('toast.generic_error', { message: res?.message || 'Error' }), 'error');
            btn.disabled = false;
            btn.textContent = t('session_mgr.btn_disconnect');
          }
        } catch (err) {
          showToast(t('toast.generic_error', { message: err.message }), 'error');
          btn.disabled = false;
          btn.textContent = t('session_mgr.btn_disconnect');
        }
      });
    });
  }

  let activeFleetGroupFilter = 'all';
  let activeFleetSearchQuery = '';

  function filterFleetDevices(devices) {
    return (devices || []).filter(d => {
      const grp = (d.group_name || 'Default').trim();
      if (activeFleetGroupFilter !== 'all' && grp.toLowerCase() !== activeFleetGroupFilter.toLowerCase()) {
        return false;
      }
      if (activeFleetSearchQuery) {
        const q = activeFleetSearchQuery.toLowerCase();
        const hay = `${d.device_name || ''} ${d.room_id || ''} ${d.group_name || ''} ${d.tags || ''} ${d.os_info || ''} ${d.notes || ''} ${d.owner_username || ''} ${d.owner_email || ''} ${d.owner_display_name || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function formatFriendlyOsInfo(rawOs) {
    const s = String(rawOs || '').trim();
    if (!s) return 'Windows 64-bit';
    const low = s.toLowerCase();
    if (low === 'win32 (nt)' || low === 'win32' || low === 'nt' || low === 'windows_nt') return 'Windows 64-bit';
    if (low === 'darwin (posix)' || low === 'darwin') return 'macOS (64-bit)';
    if (low === 'linux (posix)' || low === 'linux' || low === 'posix') return 'Linux 64-bit';
    return s;
  }

  function renderDeviceGrid(devices) {
    const rawList = devices !== undefined ? devices : currentDeviceList;
    const devList = filterFleetDevices(rawList);
    if (!devList || devList.length === 0) {
      deviceGrid.innerHTML = `
        <div class="empty-fleet" style="grid-column: 1 / -1; text-align: center; padding: 48px; background: var(--ink-1); border: 1px dashed var(--line); border-radius: var(--radius);">
          <p class="brand-font" data-i18n="dashboard.empty" style="font-size: 1.15rem; color: var(--text); margin-bottom: 8px;">${t('dashboard.empty')}</p>
          <p data-i18n="dashboard.empty_hint" style="font-size: var(--step--1); color: var(--text-muted); margin-bottom: 20px;">${t('dashboard.empty_hint')}</p>
          <div style="display:inline-flex;gap:12px;flex-wrap:wrap;justify-content:center;">
            <button id="btnEmptyAddDevice" class="btn-pill" style="border-color: var(--accent); color: var(--accent); font-weight: 600;" title="${t('dashboard.btn_add_device_title')}">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>
              <span data-i18n="dashboard.btn_add_device">${t('dashboard.btn_add_device')}</span>
            </button>
            <!-- Backward compatibility for tests: data-i18n="dashboard.btn_download_host" -->
            <button id="btnEmptyAdd" class="btn-pill" title="${t('dashboard.btn_quick_connect')}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>
              <span data-i18n="dashboard.btn_quick_connect">${t('dashboard.btn_quick_connect')}</span>
            </button>
          </div>
        </div>
      `;
      document.getElementById('btnEmptyAddDevice')?.addEventListener('click', () => {
        updateInstallModalContent();
        addDeviceModal?.classList.remove('hidden');
        setTimeout(() => placeIndicator(osTabs), 50);
      });
      document.getElementById('btnEmptyAdd')?.addEventListener('click', () => quickConnectModal.classList.remove('hidden'));
      return;
    }

    const onlineLabel = t('dashboard.status_online').toUpperCase();
    const offlineLabel = t('dashboard.status_offline').toUpperCase();
    const connectLabel = t('dashboard.btn_connect');

    const isSuperuserView = Boolean(currentUser && String(currentUser.role || '').toLowerCase() === 'superuser');
    const ownerSvg = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';

    deviceGrid.innerHTML = devList.map(d => {
      const isOnline = d.is_online === 1;
      const ownerLabel = d.owner_username || d.owner_email || d.owner_display_name || 'Unlinked';
      return `
        <div class="device-card">
          <div class="device-card-header">
            <span class="device-name brand-font" title="${escapeHtml(d.device_name)}">${escapeHtml(d.device_name)}</span>
            <span class="status-badge ${isOnline ? 'online' : 'offline'}">
              <span class="status-dot"></span><span data-i18n="${isOnline ? 'dashboard.status_online' : 'dashboard.status_offline'}">${isOnline ? onlineLabel : offlineLabel}</span>
            </span>
          </div>
          <div class="device-specs">
            <span class="spec-chip">${getOsSvg(d.os_info)} <span>${escapeHtml(formatFriendlyOsInfo(d.os_info))}</span></span>
            <span class="spec-chip">${resSvg} <span>${escapeHtml(d.resolution || '1920x1080')}</span></span>
            <span class="spec-chip">${roomSvg} <span>${escapeHtml(d.room_id)}</span></span>
            ${isSuperuserView ? `<span class="spec-chip" style="border-color: rgba(167,139,250,0.4); color: #c4b5fd;" title="Owner: ${escapeHtml(ownerLabel)}">${ownerSvg} <span>${escapeHtml(ownerLabel)}</span></span>` : ''}
            ${d.group_name && d.group_name !== 'Default' && d.group_name !== 'Mặc định' && d.group_name.toLowerCase() !== 'default' ? `<span class="spec-chip" style="border-color: var(--accent-lo); color: var(--accent);"><svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" style="margin-right:2px; vertical-align:middle;"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg><span>${escapeHtml(d.group_name)}</span></span>` : ''}
            ${d.is_admin ? '<span class="spec-chip" style="border-color: rgba(245,158,11,0.4); color: #fbbf24;">ADMIN</span>' : ''}
          </div>
          ${d.tags ? `<div class="device-tags-row" style="display:flex;gap:4px;flex-wrap:wrap;margin-top:6px;">${String(d.tags).split(',').map(tg => tg.trim()).filter(Boolean).map(tg => `<span class="mono-font" style="font-size:0.65rem;padding:1px 6px;border-radius:4px;background:rgba(34,197,94,0.1);color:var(--accent);border:1px solid rgba(34,197,94,0.25);">#${escapeHtml(tg)}</span>`).join('')}</div>` : ''}
          <div class="device-last-access mono-font" style="font-size:0.68rem;color:var(--text-faint);margin-top:6px;display:flex;justify-content:space-between;align-items:center;">
            <span>${t('dashboard.last_accessed', { time: d.last_accessed ? formatTimeAgo(new Date(d.last_accessed).getTime()) : (d.last_seen ? formatTimeAgo(new Date(d.last_seen).getTime()) : 'Vừa xong') })}</span>
            <button type="button" class="btn-edit-device-meta btn-pill" data-room="${escapeHtml(d.room_id)}" data-name="${escapeHtml(d.device_name)}" data-group="${escapeHtml(d.group_name || 'Default')}" data-tags="${escapeHtml(d.tags || '')}" data-notes="${escapeHtml(d.notes || '')}" style="padding:1px 7px;font-size:0.65rem;height:20px;" data-i18n="dashboard.btn_edit_meta">${t('dashboard.btn_edit_meta') || 'Nhóm & Thẻ'}</button>
          </div>
          <div class="device-sessions-bar" style="margin: 8px 0; display:flex; align-items:center; justify-content:space-between; font-size: 0.72rem; padding: 6px 10px; background: rgba(255,255,255,0.02); border: 1px solid var(--line); border-radius: var(--radius);">
            <span class="sessions-indicator mono-font" style="display:inline-flex; align-items:center; gap:6px; color: ${(d.session_count || 0) > 0 ? 'var(--accent)' : 'var(--text-faint)'};">
              <span class="status-dot" style="width:6px; height:6px; border-radius:50%; background: ${(d.session_count || 0) > 0 ? 'var(--accent)' : 'var(--line)'}; ${(d.session_count || 0) > 0 ? 'box-shadow: 0 0 6px var(--accent);' : ''}"></span>
              <span>${(d.session_count || 0) > 0 ? t('dashboard.sessions_connected', { count: d.session_count }) : t('dashboard.no_sessions')}</span>
            </span>
            ${(d.session_count || 0) > 0 ? `
              <button type="button" class="btn-manage-sessions btn-pill" data-room="${escapeHtml(d.room_id)}" data-name="${escapeHtml(d.device_name)}" style="padding: 2px 8px; font-size: 0.68rem; height: 22px; border-color: rgba(131, 232, 172, 0.4); color: #83e8ac; background: rgba(131, 232, 172, 0.08);" title="Quản lý & ngắt phiên kết nối">
                <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" style="margin-right:3px;"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/></svg>
                <span>${t('dashboard.btn_manage')}</span>
              </button>
            ` : ''}
          </div>
          <div class="device-card-actions" style="display:flex;gap:8px;align-items:center;margin-top:auto;">
            <button class="btn-connect-device" data-room="${d.room_id}" data-pin="${d.pin}" style="flex:1;">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>
              <span data-i18n="dashboard.btn_connect">${connectLabel}</span>
            </button>
            <button type="button" class="btn-popout-device" data-room="${escapeHtml(d.room_id)}" data-pin="${escapeHtml(d.pin || '')}" data-name="${escapeHtml(d.device_name)}" title="Mở trong tab mới / cửa sổ riêng (Popout)" aria-label="Mở trong tab mới" style="height:38px;padding:0 12px;background:rgba(255,255,255,0.03);border:1px solid var(--line);border-radius:var(--radius);color:var(--text-muted);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:all 0.15s ease;" onmouseenter="this.style.color='var(--accent-cyan)';this.style.borderColor='rgba(131, 232, 172,0.4)';this.style.background='rgba(131, 232, 172,0.08)';" onmouseleave="this.style.color='var(--text-muted)';this.style.borderColor='var(--line)';this.style.background='rgba(255,255,255,0.03)';">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
            </button>
            <button class="btn-delete-device" data-id="${d.id}" data-name="${escapeHtml(d.device_name)}" title="${t('dashboard.btn_delete')}" aria-label="${t('dashboard.btn_delete')}" style="height:38px;padding:0 12px;background:rgba(255,255,255,0.03);border:1px solid var(--line);border-radius:var(--radius);color:var(--text-muted);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:all 0.15s ease;" onmouseenter="this.style.color='#EF4444';this.style.borderColor='rgba(239,68,68,0.4)';this.style.background='rgba(239,68,68,0.08)';" onmouseleave="this.style.color='var(--text-muted)';this.style.borderColor='var(--line)';this.style.background='rgba(255,255,255,0.03)';">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18m-2 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2M10 11v6M14 11v6"/></svg>
            </button>
          </div>
        </div>
      `;
    }).join('');

    deviceGrid.querySelectorAll('.btn-manage-sessions').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openSessionManagerModal(btn.dataset.room, btn.dataset.name);
      });
    });

    deviceGrid.querySelectorAll('.btn-connect-device').forEach(btn => {
      btn.addEventListener('click', () => {
        const room = btn.dataset.room;
        const pin = btn.dataset.pin;
        startRemoteSession(defaultWsUrl, room, pin);
      });
    });

    deviceGrid.querySelectorAll('.btn-popout-device').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const room = btn.dataset.room;
        const pin = btn.dataset.pin || '';
        const popoutUrl = `/?room=${encodeURIComponent(room)}&direct=1${pin ? `#pin=${encodeURIComponent(pin)}` : ''}`;
        window.open(popoutUrl, '_blank', 'noopener,noreferrer');
      });
    });

    deviceGrid.querySelectorAll('.btn-delete-device').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = btn.dataset.id;
        const name = btn.dataset.name;
        const confirmMsg = t('dashboard.delete_confirm') || `Bạn có chắc muốn xóa máy trạm "${name}" khỏi danh sách?`;
        const confirmed = await showConfirmModal({
          title: t('dialog.confirm_title') || 'Xóa máy trạm',
          message: confirmMsg,
          confirmText: t('dialog.btn_delete') || 'Xóa',
          cancelText: t('dialog.btn_cancel') || 'Hủy',
          danger: true
        });
        if (confirmed) {
          try {
            const res = await apiFetch(`/api/devices/${id}`, 'DELETE');
            if (res && res.success) {
              await loadDeviceFleet(true);
            } else {
              await showAlertModal({
                title: t('dialog.alert_title') || 'Lỗi',
                message: res?.message || 'Lỗi khi xóa máy trạm'
              });
            }
          } catch (err) {
            console.error('Delete device error:', err);
          }
        }
      });
    });

    deviceGrid.querySelectorAll('.btn-edit-device-meta').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.preventDefault();
        const room = btn.dataset.room || '';
        const modal = document.getElementById('modalDeviceMeta');
        if (!modal) return;
        const inpRoom = document.getElementById('inpMetaRoomId');
        if (inpRoom) inpRoom.value = room;
        const sub = document.getElementById('deviceMetaSubtitle');
        if (sub) sub.textContent = `${btn.dataset.name || room} // ${room}`;
        const grp = document.getElementById('inpMetaGroupName');
        if (grp) grp.value = btn.dataset.group || 'Default';
        const tags = document.getElementById('inpMetaTags');
        if (tags) tags.value = btn.dataset.tags || '';
        const notes = document.getElementById('inpMetaNotes');
        if (notes) notes.value = btn.dataset.notes || '';
        modal.classList.remove('hidden');
      });
    });
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, m => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[m]));
  }

  // --- QUICK CONNECT MODAL ---
  btnQuickConnect.addEventListener('click', () => quickConnectModal.classList.remove('hidden'));
  btnOpenLinkModal.addEventListener('click', () => quickConnectModal.classList.remove('hidden'));
  btnCancelQC.addEventListener('click', () => quickConnectModal.classList.add('hidden'));
  document.getElementById('btnCancelQCIcon')?.addEventListener('click', () => quickConnectModal.classList.add('hidden'));

  quickConnectForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const url = qcRelayUrl.value.trim();
    const room = qcRoomId.value.trim();
    const pin = qcPin.value.trim();
    quickConnectModal.classList.add('hidden');
    startRemoteSession(url, room, pin);
  });

  function closeActiveWebSocket() {
    if (ws) {
      const oldWs = ws;
      ws = null;
      try {
        oldWs.onopen = null;
        oldWs.onclose = null;
        oldWs.onerror = null;
        oldWs.onmessage = null;
        oldWs.close();
      } catch (_) {}
    }
  }

  // --- REMOTE DESKTOP SESSION ---
  function startRemoteSession(relayUrl, roomId, pin, isAutoReconnect = false) {
    if (!isAutoReconnect) {
      stopAutoReconnect();
      setConnectingOverlayMode('default');
      resetSessionMetrics();
    }
    isUserInitiatedDisconnect = false;
    isConnected = false;
    remoteOverlaysHiddenAfterFrame = false;
    hasCompletedInitialSync = false;
    stopHostLivenessWatchdog();
    if (pingInitTimerId) {
      clearTimeout(pingInitTimerId);
      pingInitTimerId = null;
    }
    if (pingIntervalId) {
      clearInterval(pingIntervalId);
      pingIntervalId = null;
    }
    closeActiveWebSocket();
    flushClientMediaPipeline();

    lastSessionRelay = relayUrl || defaultWsUrl;
    lastSessionRoom = roomId;
    lastSessionPin = pin || '';
    currentRoom = roomId;
    currentRoomId = roomId;
    currentPin = pin || '';
    if (pin) {
      sessionStorage.setItem('meikova_relay_pin_' + roomId, pin);
    }
    try {
      const prevSaved = JSON.parse(sessionStorage.getItem('meikova_active_remote_session') || 'null');
      sessionStorage.setItem('meikova_active_remote_session', JSON.stringify({
        relayUrl: relayUrl || defaultWsUrl,
        room: roomId,
        pin: pin || (prevSaved && prevSaved.room === roomId ? prevSaved.pin : '') || '',
        sessionId: mySessionId || (prevSaved && prevSaved.room === roomId ? prevSaved.sessionId : null) || null,
        savedAt: Date.now()
      }));
    } catch (_) {}

    if (!['files', 'terminal', 'tasks', 'remote'].includes(currentView)) {
      switchView('remote', true);
    } else {
      syncUrlWithState(false);
    }
    const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
                           (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
                           window.innerWidth <= 1024;
    if (isMobileDevice) {
      setDisplayScaleMode(true);
    }
    if (!isAutoReconnect) {
      resetPerDeviceSessionState();
      roStatus.textContent = `${roomId} // ${t('ro.connecting')}`;
    }
    const connOverlay = document.getElementById('canvasConnectingOverlay');
    if (connOverlay) connOverlay.classList.remove('hidden');
    const guardOverlay = document.getElementById('unconnectedScreenGuard');
    if (guardOverlay) guardOverlay.classList.add('hidden');
    updateRoStatus();

    let socket;
    try {
      socket = new WebSocket(relayUrl);
      ws = socket;
      socket.binaryType = 'arraybuffer';
      socket.onerror = (err) => {
        if (socket !== ws) return;
        console.warn('[Client WS Error]:', err);
      };
      syncRemoteStageOverlays();
    } catch (err) {
      if (isAutoReconnect) {
        handleAutoReconnecting('ws_construct_error');
        return;
      }
      showToast(t('toast.ws_error', { error: err.message }), 'error');
      return;
    }

    socket.onopen = () => {
      if (socket !== ws) return;
      remoteOverlaysHiddenAfterFrame = false;
      hasCompletedInitialSync = false;
      resetClientE2eeSession();
      flushClientMediaPipeline();
      updateTransportBadge('relay', activeVideoCodecLabel);
      roStatus.textContent = `${roomId} // ${t('ro.authenticating')}`;
      let prevSessId = mySessionId;
      if (!prevSessId) {
        try {
          const saved = JSON.parse(sessionStorage.getItem('meikova_active_remote_session') || 'null');
          if (saved && saved.room === roomId) prevSessId = saved.sessionId || null;
        } catch (_) {}
      }
      socket.send(JSON.stringify({
        type: 'init_client',
        room_id: roomId,
        pin: pin,
        token: authToken || '',
        username: currentUser ? currentUser.username : 'Khách',
        machine_id: myMachineId,
        reconnect_session_id: prevSessId || undefined,
        is_reconnect: Boolean(isAutoReconnect || prevSessId),
        client_name: (currentUser ? currentUser.username : 'Khách') + ' (' + (navigator.userAgent.includes('Edg') ? 'Edge' : navigator.userAgent.includes('Chrome') ? 'Chrome' : 'Browser') + ')'
      }));
    };

    socket.onmessage = async (event) => {
      if (socket !== ws) return;
      // 1. Binary = Video frame
      if (event.data instanceof Blob || event.data instanceof ArrayBuffer) {
        markHostSignalAlive();
        handleIncomingFrame(event.data);
        return;
      }

      // 2. Control Messages
      try {
        let msg = JSON.parse(event.data);
        if (msg && msg.type === 'e2ee_msg') {
          msg = await decryptHostJsonE2ee(msg);
          if (!msg || typeof msg !== 'object') return;
        }

        if (msg.type === 'protocol_matrix') {
          currentProtocolMatrix = msg.matrix;
          updateProtocolUI(msg.matrix);
          return;
        }

        if (msg.type === 'tunnel_opened') {
          window.activeProtocolTunnels = window.activeProtocolTunnels || {};
          window.activeProtocolTunnels[msg.tunnel_id] = {
            protocol: msg.protocol || 'tcp',
            port: msg.port,
            status: 'ready',
            openedAt: Date.now()
          };
          showToast(t('toast.proto_tunnel_opened', {
            proto: String(msg.protocol || 'TCP').toUpperCase(),
            port: msg.port || ''
          }), 'success');
          if (currentProtocolMatrix) updateProtocolUI(currentProtocolMatrix);
          return;
        }

        if (msg.type === 'tunnel_data') {
          window.activeProtocolTunnels = window.activeProtocolTunnels || {};
          const tun = window.activeProtocolTunnels[msg.tunnel_id];
          if (tun && msg.data) {
            try {
              const raw = atob(msg.data);
              const cleanBanner = raw.replace(/[^\x20-\x7E]/g, '').trim().slice(0, 48);
              if (cleanBanner) {
                tun.lastBanner = cleanBanner;
                if (tun.protocol === 'ssh' && protoDescSsh) {
                  protoDescSsh.textContent = `${cleanBanner} (Tunnel Active)`;
                } else if (tun.protocol === 'rdp' && protoDescRdp) {
                  protoDescRdp.textContent = `X.224 Handshake OK (${cleanBanner.slice(0, 20) || 'Port 3389'})`;
                }
              }
            } catch (_) {}
          }
          return;
        }

        if (msg.type === 'tunnel_closed' || msg.type === 'tunnel_error') {
          if (window.activeProtocolTunnels && msg.tunnel_id) {
            delete window.activeProtocolTunnels[msg.tunnel_id];
          }
          return;
        }

        if (msg.type === 'tunnel_update') {
          if (typeof window.onTunnelUpdate === 'function') {
            window.onTunnelUpdate(msg.tunnel);
          }
          return;
        }

        if (msg.status === 'ok' && msg.role === 'client') {
          isConnected = true;
          lastHostActivityTime = performance.now();
          lastHostStallProbeTime = 0;
          lastObservedRtpVideoFrames = 0;
          if (isAutoReconnecting) {
            // Keep spinner up until display profile sync completes AND a BRAND-NEW post-sync live full frame paints
            isAwaitingReconnectLiveFrame = true;
            isAwaitingInitialDisplaySync = Boolean(msg.hostMeta);
            isAwaitingSyncedLiveFrame = Boolean(msg.hostMeta);
            postReconnectGraceUntil = performance.now() + 2400;
            const curAttempt = Math.max(1, autoReconnectAttempts);
            setConnectingOverlayMode('reconnecting', {
              attempt: curAttempt,
              max: MAX_AUTO_RECONNECT_ATTEMPTS,
              subtext: t('deck.reconnecting_waiting_frame', { attempt: curAttempt, max: MAX_AUTO_RECONNECT_ATTEMPTS })
            });
            // Avoid duplicate keyframe burst when hostMeta is present because client_connected + sync_display_profile
            // already deliver a fresh negotiated keyframe; only request explicitly when hostMeta is absent.
            if (!msg.hostMeta) {
              try {
                ws.send(JSON.stringify({ type: 'request_keyframe', flush: true, force_fresh: true, ts: Date.now() }));
              } catch (_) {}
            }
            if (autoReconnectHandshakeTimer) clearTimeout(autoReconnectHandshakeTimer);
            autoReconnectHandshakeTimer = setTimeout(() => {
              autoReconnectHandshakeTimer = null;
              if (isAutoReconnecting && isAwaitingReconnectLiveFrame) {
                handleAutoReconnecting('no_live_frame');
              }
            }, 4500);
          } else if (msg.hostMeta) {
            // Initial connect: keep connecting/syncing overlay up and lock user input until sync_display_profile
            // completes and the first post-sync live frame paints (eliminates pre-sync flicker & instability).
            isAwaitingInitialDisplaySync = true;
            isAwaitingSyncedLiveFrame = true;
            postReconnectGraceUntil = performance.now() + 2000;
            setConnectingOverlayMode('syncing');
            clearInitialSyncUnlockTimer();
            const unlockEpoch = streamSessionEpoch;
            initialSyncUnlockTimer = setTimeout(() => {
              initialSyncUnlockTimer = null;
              if (unlockEpoch !== streamSessionEpoch || !isConnected) return;
              if (isAwaitingInitialDisplaySync || isAwaitingSyncedLiveFrame) {
                isAwaitingInitialDisplaySync = false;
                isAwaitingSyncedLiveFrame = false;
                if (lastDecodedBitmap) {
                  remoteOverlaysHiddenAfterFrame = true;
                }
                setConnectingOverlayMode('default');
                syncRemoteStageOverlays();
                roStatus.textContent = `${roomId} // ${t('ro.connected')}`;
                updateRoStatus();
              }
            }, 3500);
          }
          mySessionId = msg.session_id || null;
          try {
            sessionStorage.setItem('meikova_active_remote_session', JSON.stringify({
              relayUrl: relayUrl || defaultWsUrl,
              room: roomId,
              pin: pin || '',
              sessionId: mySessionId,
              savedAt: Date.now()
            }));
          } catch (_) {}
          syncRemoteStageOverlays();
          if (typeof updateRemoteSessionTabs === 'function') {
            updateRemoteSessionTabs();
          }
          lastRemoteActivity = Date.now();
          lastGlobalActivity = Date.now();
          if (isAwaitingRemoteRestart) {
            stopRestartReconnectPolling();
            showToast(t('toast.restart_success'), 'success');
          }
          if (!isAwaitingReconnectLiveFrame && !isAwaitingInitialDisplaySync && !isAwaitingSyncedLiveFrame) {
            roStatus.textContent = `${roomId} // ${t('ro.connected')}`;
            updateRoStatus();
          }
          updateTerminalStatusBadge();
          if (msg.hostMeta) {
            if (msg.hostMeta.machineId && msg.hostMeta.machineId !== 'unknown') {
              activeHostMachineId = String(msg.hostMeta.machineId).trim();
            }
            updateHostResolution(msg.hostMeta.width, msg.hostMeta.height);
            if (msg.hostMeta.monitors) populateMonitors(msg.hostMeta.monitors);
            if (msg.hostMeta.deviceName) {
              const hn = document.getElementById('chatHostName');
              if (hn) hn.textContent = msg.hostMeta.deviceName;
            }
            if (typeof msg.hostMeta.isAdmin === 'boolean') {
              updateHostAdminGroupUI(msg.hostMeta.isAdmin, msg.hostMeta.hostConfig);
            }
          }
          startPingLoop(isAutoReconnecting ? 1200 : 450);
          startHostLivenessWatchdog();
          if (!hasCompletedInitialSync && msg.hostMeta) {
            hasCompletedInitialSync = true;
            syncDisplayProfileWithHost(true, { isReconnect: isAutoReconnecting });
          }
        } else if (msg.status === 'error') {
          if (isAwaitingRemoteRestart) {
            console.log('[MeikovaRelay] Host is restarting, waiting before retry:', msg.message);
            return;
          }
          if (isAutoReconnecting) {
            if (msg.code === 'RELAY_RATE_LIMITED' || msg.code === 'RELAY_SELF_LOOP') {
              stopAutoReconnect();
              const translatedFatal = (msg.code && typeof t === 'function' && t(msg.code) !== msg.code)
                ? t(msg.code)
                : (msg.message || 'Lỗi kết nối');
              showToast(t('toast.generic_error', { message: translatedFatal }), 'error');
              disconnect();
              return;
            }
            // Host still offline during progressive retry -> continue to next backoff attempt instead of aborting on attempt 1
            handleAutoReconnecting('host_offline');
            return;
          }
          const translatedError = (msg.code && typeof t === 'function' && t(msg.code) !== msg.code)
            ? t(msg.code)
            : (msg.message || 'Lỗi không xác định');
          showToast(t('toast.generic_error', { message: translatedError }), 'error');
          disconnect();
        } else if (msg.type === 'session_list') {
          roomSessions = msg.sessions || [];
          const count = msg.clientCount || roomSessions.length;
          const btnSessionCfg = document.getElementById('btnOpenSessionConfig');
          if (btnSessionCfg) {
            const span = btnSessionCfg.querySelector('span');
            if (span) span.textContent = count > 0 ? `Phiên (${count})` : (t('topbar.session_cfg') || 'Phiên');
          }
          if (currentManagingRoomId === (currentRoom || currentRoomId)) {
            renderSessionManagerList(roomSessions);
          }
          if (currentView === 'dashboard') {
            loadDeviceFleet(true);
          }
        } else if (msg.type === 'session_killed') {
          isUserInitiatedDisconnect = true;
          try { sessionStorage.removeItem('meikova_active_remote_session'); } catch (_) {}
          showToast(msg.message || t('toast.session_kicked_by_admin'), 'error');
          disconnect();
        } else if (msg.type === 'kill_session_success') {
          showToast(t('toast.peer_session_killed'), 'success');
          refreshSessionManagerList();
          loadDeviceFleet(true);
        } else if (msg.type === 'host_ready') {
          markHostSignalAlive(false);
          const nextW = parseInt(msg.width, 10) || 0;
          const nextH = parseInt(msg.height, 10) || 0;
          const resChanged = Boolean(
            msg.os_resolution_changed ||
            (remoteOverlaysHiddenAfterFrame && nextW > 0 && nextH > 0 && (nextW !== hostResolution.width || nextH !== hostResolution.height))
          );
          if (resChanged) {
            userSelectedResolutionLabel = '';
            pendingDeltaQueue.length = 0;
            pendingFrameBlob = null;
            resetVideoDecoderState();
          }
          if (nextW > 0 && nextH > 0) {
            updateHostResolution(nextW, nextH, false);
          }
          if (msg.monitors) populateMonitors(msg.monitors, msg.active_id);
          if (msg.deviceName) {
            const hn = document.getElementById('chatHostName');
            if (hn) hn.textContent = msg.deviceName;
          }
          if (msg.host_reconnected) {
            // Host reconnected with fresh default encoder state (MKV1/MKD1/Opus/WebRTC off):
            // always flush client pipeline, hold reveal until sync completes, and re-negotiate full capabilities + fresh E2EE.
            resetClientE2eeSession();
            flushClientMediaPipeline();
            remoteOverlaysHiddenAfterFrame = false;
            isAwaitingInitialDisplaySync = true;
            isAwaitingSyncedLiveFrame = true;
            postReconnectGraceUntil = performance.now() + 2400;
            hasCompletedInitialSync = true;
            setConnectingOverlayMode('syncing');
            syncRemoteStageOverlays();
            clearInitialSyncUnlockTimer();
            const reconnUnlockEpoch = streamSessionEpoch;
            initialSyncUnlockTimer = setTimeout(() => {
              initialSyncUnlockTimer = null;
              if (reconnUnlockEpoch !== streamSessionEpoch || !isConnected) return;
              isAwaitingInitialDisplaySync = false;
              isAwaitingSyncedLiveFrame = false;
              setConnectingOverlayMode('default');
              syncRemoteStageOverlays();
            }, 3500);
            startPingLoop(1200);
            syncDisplayProfileWithHost(true, { isReconnect: true });
          } else if (!hasUserManuallySelectedQuality && !hasCompletedInitialSync) {
            hasCompletedInitialSync = true;
            syncDisplayProfileWithHost(true);
          }
        } else if (msg.type === 'fps_limit_applied') {
          const appliedLim = msg.uncapped ? 0 : (parseInt(msg.fps_limit, 10) || 0);
          syncFpsLimitUI(appliedLim);
          if (msg.stream_mode) {
            updateStreamModeUI(msg.stream_mode);
          }
        } else if (msg.type === 'stream_mode_applied') {
          if (msg.stream_mode) {
            updateStreamModeUI(msg.stream_mode);
          }
        } else if (msg.type === 'color_filter_applied') {
          if (msg.color_filter) {
            updateColorFilterUI(msg.color_filter);
          }
        } else if (msg.type === 'auto_lock_disconnect_response') {
          isAutoLockDisconnectEnabled = Boolean(msg.enabled);
          document.getElementById('badgeAutoLockActive')?.classList.toggle('hidden', !isAutoLockDisconnectEnabled);
          const chkAl = document.getElementById('chkHostAutoLock');
          if (chkAl) chkAl.checked = isAutoLockDisconnectEnabled;
        } else if (msg.type === 'open_remote_url_response') {
          if (msg.success && msg.url) {
            showToast(t('toast.open_url_sent', { url: msg.url }), 'success');
          }
        } else if (msg.type === 'quality_preset_applied') {
          if (!msg.req_id || msg.req_id >= qualityPresetReqId) {
            if (typeof msg.uncapped === 'boolean' || msg.fps_limit !== undefined) {
              syncFpsLimitUI(msg.uncapped ? 0 : (parseInt(msg.fps_limit, 10) || 0));
            }
            if (qualitySelector && qualitySelector.value !== msg.preset) {
              qualitySelector.value = msg.preset;
            }
            updateQualityMenuUI(msg.preset);
            updatePixelIndicator();
            fitCanvasToViewport();
            const presetFallbackVi = {
              'native_1to1': '1:1 Chuẩn gốc (Pixel-Perfect)',
              'native_120_1to1': '1:1 @ 120 FPS Turbo',
              'auto_sync': 'Tự động tối ưu (Auto-Sync)',
              'extreme_144': '144 FPS Extreme',
              'ultra_120': '120 FPS Siêu mượt',
              'wan_60_turbo': 'WAN 60 FPS Turbo',
              'speed_60': '60 FPS Mượt mà (720p)',
              'crisp_2k_4k': '2K / 4K Cực nét (95%)',
              'crisp_hd': 'HD Nét (1080p // 85%)',
              'balanced': '30 FPS Cân bằng (900p)',
              'eco': 'Tiết kiệm băng thông (ECO 540p)',
              'grayscale': 'Đơn sắc siêu nhẹ (Mono)'
            };
            const fName = presetFallbackVi[msg.preset] || msg.preset;
            showToast(t('toast.preset_activated', { preset: fName }), 'success');
          }
        } else if (msg.type === 'display_profile_matched') {
          await handleDisplayProfileMatched(msg);
        } else if (msg.type === 'webrtc_offer') {
          handleWebRTCOffer(msg);
        } else if (msg.type === 'webrtc_ice') {
          handleWebRTCIce(msg);
        } else if (msg.type === 'p2p_status') {
          if (msg.mode === 'p2p_direct') {
            updateTransportBadge('p2p', activeVideoCodecLabel);
          } else if (msg.state === 'failed' || msg.state === 'closed') {
            updateTransportBadge('relay', activeVideoCodecLabel);
          }
        } else if (msg.type === 'monitors_list') {
          populateMonitors(msg.monitors, msg.active_id);
          if (vdDisplayBadge) {
            if (msg.is_headless) {
              vdDisplayBadge.textContent = (typeof t === 'function') ? t('virtual.display_headless') : 'KHÔNG MÀN HÌNH';
              vdDisplayBadge.style.background = 'rgba(239, 68, 68, 0.15)';
              vdDisplayBadge.style.color = '#ef4444';
              btnInstallVDisplay?.classList.remove('hidden');
            } else {
              vdDisplayBadge.textContent = (typeof t === 'function') ? t('virtual.display_active') : 'SẴN SÀNG';
              vdDisplayBadge.style.background = 'rgba(34, 197, 94, 0.15)';
              vdDisplayBadge.style.color = '#22c55e';
              btnInstallVDisplay?.classList.add('hidden');
            }
          }
        } else if (msg.type === 'cursor_update') {
          applyHostCursor(msg.cursor);
        } else if (msg.type === 'clipboard_sync') {
          lastSyncedClientClipboard = msg.text || '';
          if (document.activeElement !== clipboardViewer) {
            clipboardViewer.value = msg.text || '';
          }
          if (navigator.clipboard && navigator.clipboard.writeText && msg.text) {
            navigator.clipboard.writeText(msg.text).catch(() => {});
          }
        } else if (msg.type === 'clipboard_sync_image') {
          handleIncomingClipboardImage(msg.data, msg.mime);
        } else if (msg.type === 'clipboard_sync_files') {
          handleIncomingClipboardFiles(msg.files);
        } else if (msg.type === 'clipboard_sync_ack') {
          if (!msg.success) {
            showToast(t('toast.clip_update_failed'), 'error');
          }
        } else if (msg.type === 'clipboard_sync_image_ack') {
          if (!msg.success) {
            showToast(t('toast.clip_image_paste_failed'), 'error');
          }
        } else if (msg.type === 'clipboard_sync_files_ack') {
          // Silent ack for high-frequency clipboard sync
        } else if (msg.type === 'terminal_output') {
          handleTerminalOutput(msg.data || '');
        } else if (msg.type === 'telemetry_response') {
          handleTelemetryData(msg.data);
        } else if (msg.type === 'telemetry_pulse') {
          handleTelemetryPulse(msg);
        } else if (msg.type === 'unstick_inputs_result' || msg.type === 'emergency_unstick_result' || msg.type === 'unstick_inputs_response' || msg.type === 'emergency_unstick_response') {
          showToast(t('toast.unstick_success') || 'Đã giải phóng toàn bộ phím và chuột bị kẹt!', 'success');
        } else if (msg.type === 'unlock_workstation_result' || msg.type === 'unlock_workstation_response') {
          if (msg.success) {
            showToast(msg.message || t('toast.unlock_success') || 'Đã gửi lệnh mở khóa máy trạm!', 'success');
            document.getElementById('modalSendPassword')?.classList.add('hidden');
            document.getElementById('secureDesktopBanner')?.classList.add('hidden');
          } else {
            const errTxt = (msg.reason === 'WINLOGON_SYSTEM_REQUIRED' || msg.requires_system)
              ? (t('toast.unlock_system_required') || 'Máy trạm cần chạy dưới Windows System Service (LocalSystem) để mở khóa Winlogon.')
              : (msg.message || t('toast.unlock_failed') || 'Không thể mở khóa máy trạm');
            showToast(errTxt, 'error', 5500);
          }
        } else if (msg.type === 'secure_desktop_locked') {
          const banner = document.getElementById('secureDesktopBanner');
          if (banner) {
            banner.classList.toggle('hidden', !msg.locked);
          }
          if (!msg.locked) {
            flushClientMediaPipeline();
            lastRealFrameRxTime = performance.now();
            lastUserInputTime = 0;
            sendFastControl({ type: 'request_keyframe', flush: true, force_fresh: true, ts: Date.now() });
          }
        } else if (msg.type === 'desktop_switched') {
          // Host transitioned Default <-> Winlogon (Lock/Unlock/UAC): flush stale pre-lock buffers immediately!
          flushClientMediaPipeline();
          lastRealFrameRxTime = performance.now();
          lastUserInputTime = 0;
          if (!msg.secure_denied) {
            sendFastControl({ type: 'request_keyframe', flush: true, force_fresh: true, ts: Date.now() });
          }
        } else if (msg.type === 'auto_wakeup_response') {
          if (msg.requires_admin) {
            showToast(msg.message || t('toast.requires_admin'), 'warning');
          } else if (msg.success) {
            showToast(msg.message || t('toast.config_saved_success'), 'success');
          } else {
            showToast(msg.message || t('toast.generic_error', { message: 'Auto-Wakeup failed' }), 'error');
          }
        } else if (msg.type === 'process_list_response') {
          handleProcessList(msg.processes || []);
        } else if (msg.type === 'process_kill_response') {
          showToast(msg.success ? t('toast.process_killed', { pid: msg.pid }) : t('toast.process_kill_failed', { pid: msg.pid }), msg.success ? 'success' : 'error');
          if (currentView === 'tasks') requestTelemetryAndTasks();
        } else if (msg.type === 'file_browse_response') {
          renderFolderBrowser(msg.data);
          renderFullFileExplorer(msg.data);
        } else if (msg.type === 'file_delete_response') {
          showToast(msg.success ? t('toast.file_deleted') : t('toast.file_delete_failed'), msg.success ? 'success' : 'error');
          requestBrowsePath(remoteCurrentPath);
        } else if (msg.type === 'file_create_folder_response') {
          if (msg.result && msg.result.success) {
            showToast(t('toast.mkdir_success'), 'success');
            requestBrowsePath(remoteCurrentPath);
          } else {
            showToast(t('toast.mkdir_failed', { error: msg.result?.error || 'Unknown' }), 'error');
          }
        } else if (msg.type === 'file_copy_response') {
          if (msg.result && msg.result.success) {
            showToast(t('files.copy_success') || 'Đã sao chép tệp/thư mục thành công', 'success');
            requestBrowsePath(remoteCurrentPath);
          } else {
            showToast(t('toast.file_copy_failed', { error: msg.result?.error || 'Failed' }), 'error');
          }
        } else if (msg.type === 'file_move_response') {
          if (msg.result && msg.result.success) {
            showToast(t('files.move_success') || 'Đã di chuyển tệp/thư mục thành công', 'success');
            explorerClipboard = null;
            updatePasteButtonState();
            requestBrowsePath(remoteCurrentPath);
          } else {
            showToast(t('toast.file_move_failed', { error: msg.result?.error || 'Failed' }), 'error');
          }
        } else if (msg.type === 'file_rename_response') {
          if (msg.result && msg.result.success) {
            showToast(t('files.rename_success') || 'Đã đổi tên tệp/thư mục thành công', 'success');
            requestBrowsePath(remoteCurrentPath);
          } else {
            showToast(t('toast.file_rename_failed', { error: msg.result?.error || 'Failed' }), 'error');
          }
        } else if (msg.type === 'file_read_response') {
          handleFileReadResponse(msg);
        } else if (msg.type === 'file_save_response') {
          handleFileSaveResponse(msg);
        } else if (msg.type === 'file_upload_progress') {
          uploadPercent.textContent = `${msg.progress}%`;
          uploadProgressBar.style.width = `${msg.progress}%`;
          if (expTransferProgress && !expTransferProgress.classList.contains('hidden')) {
            expTransferPercent.textContent = `${msg.progress}%`;
            expTransferFill.style.width = `${msg.progress}%`;
          }
        } else if (msg.type === 'file_upload_result') {
          uploadProgressContainer.classList.add('hidden');
          if (expTransferProgress) expTransferProgress.classList.add('hidden');
          showToast(t('toast.upload_success', { filename: msg.result.filename }), 'success');
          requestBrowsePath(remoteCurrentPath);
        } else if (msg.type === 'file_download_start') {
          activeDownloads[msg.transfer_id] = {
            filename: msg.filename,
            totalBytes: msg.filesize,
            receivedBytes: 0,
            chunks: []
          };
          if (expTransferProgress) {
            expTransferProgress.classList.remove('hidden');
            expTransferLabel.textContent = t('files.downloading_fmt', { name: msg.filename, size: formatBytes(msg.filesize) });
            expTransferPercent.textContent = '0%';
            expTransferFill.style.width = '0%';
          }
        } else if (msg.type === 'file_download_chunk') {
          const dl = activeDownloads[msg.transfer_id];
          if (dl) {
            const buf = base64ToArrayBuffer(msg.data);
            dl.chunks.push(buf);
            dl.receivedBytes = (dl.receivedBytes || 0) + buf.byteLength;
            const pct = Math.min(100, Math.round((dl.receivedBytes / Math.max(1, dl.totalBytes)) * 100));
            if (expTransferProgress && !expTransferProgress.classList.contains('hidden')) {
              expTransferPercent.textContent = `${pct}%`;
              expTransferFill.style.width = `${pct}%`;
            }
          }
        } else if (msg.type === 'file_download_finish') {
          const dl = activeDownloads[msg.transfer_id];
          if (dl) {
            const blob = new Blob(dl.chunks, { type: 'application/octet-stream' });
            downloadBlob(blob, dl.filename);
            delete activeDownloads[msg.transfer_id];
            if (expTransferProgress) expTransferProgress.classList.add('hidden');
            showToast(t('toast.download_success', { filename: dl.filename }), 'success');
          }
        } else if (msg.type === 'file_download_error') {
          if (expTransferProgress) expTransferProgress.classList.add('hidden');
          showToast(t('toast.upload_failed', { error: msg.message }), 'error');
          delete activeDownloads[msg.transfer_id];
        } else if (msg.type === 'pong') {
          const msgTs = Number(msg.ts || 0);
          const nowMono = performance.now();
          const nowWall = Date.now();
          let rtt;
          if (msgTs > 0 && msgTs < 1e12 && nowMono >= msgTs && (nowMono - msgTs) < 60000) {
            rtt = Math.max(1, Math.round(nowMono - msgTs));
          } else if (msgTs >= 1e12 && nowWall >= msgTs && (nowWall - msgTs) < 60000) {
            rtt = Math.max(1, Math.round(nowWall - msgTs));
          } else {
            rtt = Math.max(1, Math.round(nowMono - lastPingSend));
          }
          if (msg.host_online === false && isConnected && !isAwaitingRemoteRestart && !isUserInitiatedDisconnect) {
            handleAutoReconnecting('host_offline');
            return;
          }
          // Skip reporting browser background-tab throttled RTT or post-reconnect initial IDR burst spikes back to Host
          // (prevents false congestion collapse and >1000ms HUD spikes right after reconnect!)
          const tabRecentlyResumed = (nowMono - lastTabVisibleTs) < 1500;
          const inReconnectGrace = nowMono < postReconnectGraceUntil;
          if (inReconnectGrace && rtt > 350) {
            // Transient reconnect keyframe burst outlier: do not poison sparkline or Host DCC; probe again cleanly soon
            if (!pingInitTimerId && ws && ws.readyState === WebSocket.OPEN && !document.hidden) {
              pingInitTimerId = setTimeout(() => {
                pingInitTimerId = null;
                if (isConnected && !document.hidden && ws && ws.readyState === WebSocket.OPEN) {
                  lastPingSend = performance.now();
                  try { ws.send(JSON.stringify({ type: 'ping', ts: Math.round(lastPingSend) })); } catch (_) {}
                }
              }, 500);
            }
          } else {
            metricPing.textContent = rtt;
            lastMeasuredRttMs = rtt;
            recordPingSample(rtt);
            if (typeof syncAudioWorkletJitterConfig === 'function') {
              syncAudioWorkletJitterConfig(false);
            }
            if (ws && ws.readyState === WebSocket.OPEN && !isAwaitingReconnectLiveFrame && !document.hidden && !tabRecentlyResumed && !inReconnectGrace) {
              try { ws.send(JSON.stringify({ type: 'client_rtt', rtt_ms: rtt })); } catch (_) {}
            }
            if (rtt >= 380 && !pingInitTimerId && ws && ws.readyState === WebSocket.OPEN && !document.hidden) {
              pingInitTimerId = setTimeout(() => {
                pingInitTimerId = null;
                if (isConnected && !document.hidden && ws && ws.readyState === WebSocket.OPEN) {
                  lastPingSend = performance.now();
                  try { ws.send(JSON.stringify({ type: 'ping', ts: Math.round(lastPingSend) })); } catch (_) {}
                }
              }, 650);
            }
          }
        } else if (msg.type === 'chat_message') {
          appendChatMessage(msg.sender || 'Máy trạm', msg.message, false);
          const isChatVisible = shelfDrawer.classList.contains('open') && !shelfChatTab.classList.contains('hidden');
          if (!isChatVisible) {
            const chatUnreadDot = document.getElementById('chatUnreadDot');
            const tabChatUnreadDot = document.getElementById('tabChatUnreadDot');
            if (chatUnreadDot) chatUnreadDot.classList.remove('hidden');
            if (tabChatUnreadDot) tabChatUnreadDot.classList.remove('hidden');
            playChatNotificationSound();
            showToast(`${msg.sender || t('shelf.chat_welcome_title')}: ${msg.message}`, 'info');
          }
        } else if (msg.type === 'audio_chunk') {
          if (isAudioStreaming && msg.data) {
            const raw = base64ToArrayBuffer(msg.data);
            playPcmAudioChunk(raw, msg.rate || 48000, msg.channels || 2);
          }
        } else if (msg.type === 'audio_stream_status') {
          updateAudioStreamUi(msg.enabled);
          if (msg.enabled && msg.has_device === false) {
            showConfirmModal({
              title: t('audio.no_speaker_title'),
              message: t('audio.no_speaker_desc'),
              confirmText: t('audio.install_btn'),
              cancelText: t('audio.dismiss_btn')
            }).then(confirmed => {
              if (confirmed) {
                showToast(t('toast.installing_vb_audio'), 'info');
                ws.send(JSON.stringify({ type: 'install_virtual_audio' }));
              }
            });
          } else {
            showToast(msg.enabled ? t('toast.audio_enabled') : t('toast.audio_disabled'), msg.enabled ? 'success' : 'info');
          }
        } else if (msg.type === 'virtual_audio_install_result') {
          if (msg.success || msg.has_device) {
            hostHasAudioOutput = true;
            if (vdAudioBadge) {
              vdAudioBadge.textContent = (typeof t === 'function') ? t('virtual.audio_active') : 'SẴN SÀNG';
              vdAudioBadge.style.background = 'rgba(34, 197, 94, 0.15)';
              vdAudioBadge.style.color = '#22c55e';
              btnInstallVAudio?.classList.add('hidden');
            }
            showToast(msg.message || t('toast.virtual_audio_success'), 'success');
            toggleAudioStream(true);
          } else {
            showToast(msg.message || t('toast.virtual_audio_failed'), 'error');
          }
        } else if (msg.type === 'screen_resolution_result') {
          isResolutionSwitching = false;
          if (resolutionSwitchTimeout) { clearTimeout(resolutionSwitchTimeout); resolutionSwitchTimeout = null; }
          if (msg.success) {
            showToast(t('toast.resolution_changed', { res: `${msg.width}x${msg.height}` }), 'success');
            if (isNativeResolutionSelected) {
              updateHostResolution(msg.width, msg.height, true);
              updateResolutionUi(0, 0, 'GỐC');
            } else {
              updateHostResolution(msg.width, msg.height, true);
              updateResolutionUi(msg.width, msg.height, userSelectedResolutionLabel || undefined);
            }
          } else {
            showToast(t('toast.resolution_failed'), 'error');
          }
        } else if (msg.type === 'stream_mode_updated' || msg.type === 'stream_mode_applied') {
          if (msg.stream_mode) {
            currentStreamMode = msg.stream_mode;
            updateStreamModeUI(currentStreamMode);
          }
        } else if (msg.type === 'virtual_display_result') {
          if (msg.success) {
            showToast(msg.message || t('toast.virtual_display_success'), 'success');
          } else {
            showToast(msg.message || t('toast.virtual_display_failed'), 'error');
          }
        } else if (msg.type === 'client_mic_status') {
          updateMicUi(msg.enabled);
        } else if (msg.type === 'audio_capabilities') {
          console.log('[MeikovaRelay] Host audio capabilities:', msg);
          hostHasAudioOutput = (msg.has_output_device !== false);
          if (vdAudioBadge) {
            if (msg.has_output_device === false) {
              vdAudioBadge.textContent = (typeof t === 'function') ? t('virtual.audio_missing') : 'CHƯA CÓ LOA';
              vdAudioBadge.style.background = 'rgba(239, 68, 68, 0.15)';
              vdAudioBadge.style.color = '#ef4444';
              btnInstallVAudio?.classList.remove('hidden');
              if (btnToggleAudio) {
                btnToggleAudio.title = ((typeof t === 'function') ? t('virtual.audio_missing') : 'Máy trạm chưa có loa ngoài') + ' (Click để cài đặt Loa Ảo)';
              }
            } else {
              vdAudioBadge.textContent = (typeof t === 'function') ? t('virtual.audio_active') : 'SẴN SÀNG';
              vdAudioBadge.style.background = 'rgba(34, 197, 94, 0.15)';
              vdAudioBadge.style.color = '#22c55e';
              btnInstallVAudio?.classList.add('hidden');
              if (btnToggleAudio) {
                btnToggleAudio.title = isAudioStreaming ? t('deck.audio_mute_title') : t('deck.audio_unmute_title');
              }
              if (!isAudioStreaming && !hasAutoEnabledAudio) {
                hasAutoEnabledAudio = true;
                toggleAudioStream(true);
              }
            }
          }
        } else if (msg.type === 'block_input_response') {
          if (msg.requires_admin) {
            updateBlockInputUi(false);
            showToast(t('toast.requires_admin_block_input') || t('toast.requires_admin'), 'warning');
          } else if (msg.success === false) {
            updateBlockInputUi(false);
            showToast(t('toast.block_input_error') || 'Không thể thay đổi trạng thái khóa bàn phím & chuột', 'error');
          } else {
            updateBlockInputUi(!!msg.blocked);
          }
        } else if (msg.type === 'privacy_curtain_response') {
          if (msg.requires_admin) {
            updateCurtainUi(false);
            showToast(t('toast.requires_admin_curtain') || t('toast.requires_admin'), 'warning');
          } else if (msg.success === false) {
            updateCurtainUi(false);
            showToast(t('toast.curtain_error', { error: msg.error || 'Failed' }), 'error');
          } else {
            updateCurtainUi(!!msg.enabled);
          }
        } else if (msg.type === 'system_hotkey_response') {
          if (msg.requires_admin) {
            showToast(t('toast.requires_admin_hotkey') || t('toast.requires_admin'), 'warning');
          }
        } else if (msg.type === 'power_action_response') {
          if (msg.requires_admin) {
            showToast(t('toast.requires_admin_power') || t('toast.requires_admin'), 'warning');
          }
        } else if (msg.type === 'host_capabilities') {
          updateHostAdminGroupUI(Boolean(msg.is_admin), msg.host_config || msg.config || null, msg);
        } else if (msg.type === 'host_config_response') {
          updateHostAdminGroupUI(Boolean(msg.is_admin), msg.config || msg.host_config || null, msg);
          if (msg.updated || msg.success) {
            showToast(
              msg.requires_admin ? (t('toast.config_saved_admin_partial') || t('toast.requires_admin')) : (t('toast.config_saved_success') || 'Đã cập nhật cấu hình máy trạm thành công!'),
              msg.requires_admin ? 'warning' : 'success'
            );
          }
        } else if (msg.type === 'admin_elevation_response') {
          updateHostAdminGroupUI(Boolean(msg.is_admin), null, msg);
          showToast(msg.message || (msg.success ? t('toast.uac_sent') : t('toast.uac_failed')), msg.success ? 'info' : 'warning');
        } else if (msg.type === 'file_create_response') {
          if (msg.result && msg.result.success) {
            showToast(t('toast.create_file_success'), 'success');
            requestBrowsePath(remoteCurrentPath);
            if (msg.result.path && isEditableFile(msg.result.path)) {
              openFileInEditor(msg.result.path);
            }
          } else {
            showToast(msg.result?.error || t('toast.create_file_failed'), 'error');
          }
        } else if (msg.type === 'file_search_response') {
          const searchPayload = msg.data || msg.result;
          if (searchPayload && (searchPayload.success !== false)) {
            currentExplorerItems = searchPayload.items || searchPayload.results || [];
            filterAndRenderItems();
            showToast(t('toast.search_results', { count: currentExplorerItems.length, query: searchPayload.query || msg.query || '' }), 'info');
          }
        } else if (msg.type === 'wake_on_lan_response') {
          const wolRes = msg.result || msg;
          showToast(wolRes.message || (wolRes.success ? t('toast.wol_sent') : t('toast.wol_failed')), wolRes.success ? 'success' : 'error');
        } else if (msg.type === 'host_disconnected') {
          if (isAwaitingRemoteRestart) {
            handleRemoteRestartReconnecting();
            return;
          }
          // Host disconnected or lost network -> run 3 progressive retries (3s -> 6s -> 12s), then disconnect & purge session
          handleAutoReconnecting('host_disconnected');
        }
      } catch (err) {
        console.error('WS parse error:', err);
      }
    };

    socket.onclose = (ev) => {
      if (socket !== ws) return;
      if (isAwaitingRemoteRestart) {
        handleRemoteRestartReconnecting();
        return;
      }
      if (isUserInitiatedDisconnect) {
        disconnect();
        return;
      }
      // If was connected or already reconnecting, attempt resilient auto-reconnect
      if (isConnected || isAutoReconnecting || (lastSessionRoom && currentView === 'remote')) {
        handleAutoReconnecting();
        return;
      }
      const reason = ev && ev.reason ? t('toast.host_disconnected_reason', { reason: ev.reason }) : t('toast.host_disconnected');
      showToast(reason, 'error');
      disconnect();
    };
  }

  function handleRemoteRestartReconnecting() {
    if (!isAwaitingRemoteRestart) return;
    closeActiveWebSocket();
    isConnected = false;
    hasPromptedHeadlessDisplay = false;
    roStatus.textContent = `${restartReconnectRoom} // ${t('ro.rebooting')}`;

    if (restartReconnectTimer) return;

    showToast(t('toast.rebooting_reconnecting'), 'info', 4000);
    restartAttemptCount = 0;

    restartReconnectTimer = setInterval(() => {
      if (!isAwaitingRemoteRestart) {
        clearInterval(restartReconnectTimer);
        restartReconnectTimer = null;
        return;
      }
      restartAttemptCount++;
      roStatus.textContent = `${restartReconnectRoom} // ${t('ro.reconnecting')} (${restartAttemptCount})`;
      startRemoteSession(restartReconnectRelay || defaultWsUrl, restartReconnectRoom, restartReconnectPin);
    }, 5000);
  }

  function stopRestartReconnectPolling() {
    isAwaitingRemoteRestart = false;
    if (restartReconnectTimer) {
      clearInterval(restartReconnectTimer);
      restartReconnectTimer = null;
    }
    restartAttemptCount = 0;
  }

  function setConnectingOverlayMode(mode, opts = {}) {
    const connOverlay = document.getElementById('canvasConnectingOverlay');
    const titleEl = document.getElementById('connectingOverlayTitle') || connOverlay?.querySelector('.connecting-text');
    const subEl = document.getElementById('connectingOverlaySubtext') || connOverlay?.querySelector('.connecting-subtext');
    const stepsEl = document.getElementById('connectingRetrySteps');
    const cancelBtn = document.getElementById('btnCancelReconnect');
    if (!connOverlay) return;

    if (mode === 'reconnecting') {
      const attempt = Math.max(1, Number(opts.attempt || 1));
      const max = Math.max(1, Number(opts.max || MAX_AUTO_RECONNECT_ATTEMPTS));
      connOverlay.classList.add('is-reconnecting');
      connOverlay.classList.remove('hidden');
      if (titleEl) {
        titleEl.textContent = opts.title || t('deck.reconnecting_title', { attempt, max });
      }
      if (subEl && typeof opts.subtext === 'string') {
        subEl.textContent = opts.subtext;
      }
      if (stepsEl) {
        stepsEl.classList.remove('hidden');
        stepsEl.querySelectorAll('.retry-step-pill').forEach((pill) => {
          const stepNum = parseInt(pill.dataset.retryStep || '0', 10);
          pill.classList.remove('is-active', 'is-failed');
          if (stepNum > 0 && stepNum < attempt) {
            pill.classList.add('is-failed');
          } else if (stepNum === attempt) {
            pill.classList.add('is-active');
          }
        });
      }
      if (cancelBtn) cancelBtn.classList.remove('hidden');
    } else if (mode === 'syncing') {
      connOverlay.classList.remove('is-reconnecting');
      connOverlay.classList.remove('hidden');
      if (titleEl) {
        titleEl.textContent = opts.title || t('deck.syncing_title') || 'ĐANG ĐỒNG BỘ TỐI ƯU HIỂN THỊ...';
      }
      if (subEl) {
        subEl.textContent = typeof opts.subtext === 'string'
          ? opts.subtext
          : (t('deck.syncing_hint') || 'Đang hiệu chuẩn độ phân giải, codec H.264/4:4:4 và độ trễ trước khi mở màn hình');
      }
      if (stepsEl) {
        stepsEl.classList.add('hidden');
        stepsEl.querySelectorAll('.retry-step-pill').forEach((pill) => pill.classList.remove('is-active', 'is-failed'));
      }
      if (cancelBtn) cancelBtn.classList.add('hidden');
    } else {
      connOverlay.classList.remove('is-reconnecting');
      if (titleEl) titleEl.textContent = t('deck.waiting_signal');
      if (subEl) subEl.textContent = t('deck.waiting_hint');
      if (stepsEl) {
        stepsEl.classList.add('hidden');
        stepsEl.querySelectorAll('.retry-step-pill').forEach((pill) => pill.classList.remove('is-active', 'is-failed'));
      }
      if (cancelBtn) cancelBtn.classList.add('hidden');
    }
  }

  function flushClientMediaPipeline() {
    streamSessionEpoch++;
    pendingFrameBlob = null;
    pendingDeltaQueue.length = 0;
    isFrameRendering = false;
    lastDecodedBlobSize = -1;
    lastDecodedSig = '';
    if (scheduledLimitRenderTimer) {
      clearTimeout(scheduledLimitRenderTimer);
      scheduledLimitRenderTimer = null;
    }
    if (typeof p2pFragmentMap !== 'undefined' && p2pFragmentMap && typeof p2pFragmentMap.clear === 'function') {
      p2pFragmentMap.clear();
    }
    if (typeof cancelPendingVSyncPaint === 'function') {
      cancelPendingVSyncPaint();
    }
    if (typeof resetVideoDecoderState === 'function') {
      resetVideoDecoderState();
    }
    if (typeof closeWebRTCPeer === 'function') {
      closeWebRTCPeer();
    }
    if (lastDecodedBitmap) {
      closeSurfaceObject(lastDecodedBitmap);
      lastDecodedBitmap = null;
    }
    if (typeof opusAudioDecoder !== 'undefined' && opusAudioDecoder) {
      try { if (opusAudioDecoder.state !== 'closed') opusAudioDecoder.close(); } catch (_) {}
      opusAudioDecoder = null;
      opusConfiguredRate = 0;
      opusConfiguredCh = 0;
    }
    if (typeof pendingWorkletChunks !== 'undefined') {
      pendingWorkletChunks.length = 0;
    }
    if (typeof audioWorkletNode !== 'undefined' && audioWorkletNode && audioWorkletNode.port) {
      try { audioWorkletNode.port.postMessage({ type: 'reset' }); } catch (_) {}
    }
    lastUserInputTime = 0;
    smoothedDisplayFps = 0;
    frameCount = 0;
    lastFpsUpdate = performance.now();
  }

  function markHostSignalAlive(isFreshFullFramePainted = false) {
    lastHostActivityTime = performance.now();
    lastHostStallProbeTime = 0;
    if (isFreshFullFramePainted && isAutoReconnecting && isAwaitingReconnectLiveFrame) {
      stopAutoReconnect();
      // Start FPS & RTT measurement cleanly from the moment the first live post-reconnect frame paints
      frameCount = 0;
      smoothedDisplayFps = 0;
      lastFpsUpdate = performance.now();
      pingSamples.length = 0;
      postReconnectGraceUntil = performance.now() + 1800;
      startPingLoop(850);
      syncRemoteStageOverlays();
      const targetRoom = currentRoom || lastSessionRoom || 'ROOM';
      roStatus.textContent = `${targetRoom} // ${t('ro.connected')}`;
      updateRoStatus();
      showToast(t('toast.auto_reconnected') || 'Đã kết nối lại máy trạm thành công!', 'success', 2500);
    }
  }

  function stopHostLivenessWatchdog() {
    if (hostLivenessWatchdogId) {
      clearInterval(hostLivenessWatchdogId);
      hostLivenessWatchdogId = null;
    }
  }

  function startHostLivenessWatchdog() {
    stopHostLivenessWatchdog();
    lastHostActivityTime = performance.now();
    lastHostStallProbeTime = 0;
    lastObservedRtpVideoFrames = 0;
    hostLivenessWatchdogId = setInterval(() => {
      if (!isConnected || isAutoReconnecting || isAwaitingRemoteRestart || isUserInitiatedDisconnect) {
        return;
      }
      if (document.hidden) {
        lastHostActivityTime = performance.now();
        return;
      }
      const now = performance.now();
      // Account for WebRTC RTP <video> stream frames when P2P video track is active
      const rvEl = document.getElementById('remoteVideo');
      if (rvEl && !rvEl.classList.contains('hidden') && rvEl.srcObject) {
        const quality = typeof rvEl.getVideoPlaybackQuality === 'function' ? rvEl.getVideoPlaybackQuality() : null;
        const decoded = quality ? (quality.totalVideoFrames || 0) : (rvEl.webkitDecodedFrameCount || 0);
        if (decoded > lastObservedRtpVideoFrames) {
          lastObservedRtpVideoFrames = decoded;
          lastHostActivityTime = now;
          return;
        }
      }
      const silenceMs = now - lastHostActivityTime;
      if (silenceMs >= HOST_STALL_PROBE_MS && (now - lastHostStallProbeTime) >= 2500) {
        lastHostStallProbeTime = now;
        if (ws && ws.readyState === WebSocket.OPEN) {
          try {
            lastPingSend = performance.now();
            ws.send(JSON.stringify({ type: 'request_keyframe', flush: true, ts: Date.now() }));
            ws.send(JSON.stringify({ type: 'ping', ts: Math.round(lastPingSend) }));
          } catch (_) {}
        }
      }
      if (currentView === 'remote' && silenceMs >= HOST_STALL_TIMEOUT_MS) {
        handleAutoReconnecting('host_stall');
      }
    }, 1000);
  }

  function stopAutoReconnect() {
    if (autoReconnectTimer) {
      clearTimeout(autoReconnectTimer);
      autoReconnectTimer = null;
    }
    if (autoReconnectCountdownTimer) {
      clearInterval(autoReconnectCountdownTimer);
      autoReconnectCountdownTimer = null;
    }
    if (autoReconnectHandshakeTimer) {
      clearTimeout(autoReconnectHandshakeTimer);
      autoReconnectHandshakeTimer = null;
    }
    isAutoReconnecting = false;
    isAwaitingReconnectLiveFrame = false;
    autoReconnectAttempts = 0;
    if (!isAwaitingInitialDisplaySync && !isAwaitingSyncedLiveFrame) {
      setConnectingOverlayMode('default');
    }
  }

  function handleAutoReconnecting(reason = 'disconnect') {
    if (isUserInitiatedDisconnect || !lastSessionRoom) {
      disconnect();
      return;
    }
    if (isAwaitingRemoteRestart) {
      handleRemoteRestartReconnecting();
      return;
    }
    if (isAutoReconnecting && autoReconnectTimer) return;

    if (autoReconnectHandshakeTimer) {
      clearTimeout(autoReconnectHandshakeTimer);
      autoReconnectHandshakeTimer = null;
    }
    if (autoReconnectCountdownTimer) {
      clearInterval(autoReconnectCountdownTimer);
      autoReconnectCountdownTimer = null;
    }
    stopHostLivenessWatchdog();
    if (pingInitTimerId) {
      clearTimeout(pingInitTimerId);
      pingInitTimerId = null;
    }
    if (pingIntervalId) {
      clearInterval(pingIntervalId);
      pingIntervalId = null;
    }
    if (typeof releaseAllHeldRemoteInputs === 'function') releaseAllHeldRemoteInputs(false);
    setNetworkSyncOverlay(false);

    isAutoReconnecting = true;
    isAwaitingReconnectLiveFrame = false;
    isAwaitingInitialDisplaySync = false;
    isAwaitingSyncedLiveFrame = false;
    clearInitialSyncUnlockTimer();
    resetClientE2eeSession();
    isConnected = false;

    closeActiveWebSocket();
    // Immediately wipe all queued pre-glitch blobs, deltas, P2P fragments, VSync surfaces & WebCodecs DPB
    flushClientMediaPipeline();

    // All 3 progressive retries exhausted -> disconnect and permanently clear the session
    if (autoReconnectAttempts >= MAX_AUTO_RECONNECT_ATTEMPTS) {
      stopAutoReconnect();
      showToast(
        t('toast.auto_reconnect_failed') || 'Không thể kết nối lại máy trạm sau 3 lần thử. Đã ngắt kết nối và xóa phiên.',
        'error',
        4500
      );
      disconnect();
      return;
    }

    const attemptIndex = autoReconnectAttempts;
    const nextAttempt = attemptIndex + 1;
    const delayMs = AUTO_RECONNECT_DELAYS_MS[attemptIndex] || 12000;
    const targetRoom = lastSessionRoom || currentRoomId || 'ROOM';

    if (attemptIndex === 0) {
      showToast(t('toast.auto_reconnecting') || 'Mất kết nối máy trạm. Đang tự động thử kết nối lại (tối đa 3 lần)...', 'warning', 3200);
    }

    let remainingSec = Math.max(1, Math.ceil(delayMs / 1000));
    const renderCountdown = () => {
      setConnectingOverlayMode('reconnecting', {
        attempt: nextAttempt,
        max: MAX_AUTO_RECONNECT_ATTEMPTS,
        subtext: t('deck.reconnecting_countdown', {
          attempt: nextAttempt,
          max: MAX_AUTO_RECONNECT_ATTEMPTS,
          seconds: remainingSec
        })
      });
      roStatus.textContent = `${targetRoom} // ${t('ro.reconnecting')} (${nextAttempt}/${MAX_AUTO_RECONNECT_ATTEMPTS} · ${remainingSec}s)`;
    };
    renderCountdown();

    autoReconnectCountdownTimer = setInterval(() => {
      remainingSec = Math.max(0, remainingSec - 1);
      if (remainingSec <= 0) {
        clearInterval(autoReconnectCountdownTimer);
        autoReconnectCountdownTimer = null;
        return;
      }
      renderCountdown();
    }, 1000);

    autoReconnectTimer = setTimeout(() => {
      autoReconnectTimer = null;
      if (autoReconnectCountdownTimer) {
        clearInterval(autoReconnectCountdownTimer);
        autoReconnectCountdownTimer = null;
      }
      if (!isAutoReconnecting || isUserInitiatedDisconnect) return;

      autoReconnectAttempts = nextAttempt;
      setConnectingOverlayMode('reconnecting', {
        attempt: nextAttempt,
        max: MAX_AUTO_RECONNECT_ATTEMPTS,
        subtext: t('deck.reconnecting_attempting', {
          attempt: nextAttempt,
          max: MAX_AUTO_RECONNECT_ATTEMPTS
        })
      });
      roStatus.textContent = `${targetRoom} // ${t('ro.reconnecting')} (${nextAttempt}/${MAX_AUTO_RECONNECT_ATTEMPTS})`;

      // Guard against hanging TCP/WS handshakes during retry
      autoReconnectHandshakeTimer = setTimeout(() => {
        autoReconnectHandshakeTimer = null;
        if (isAutoReconnecting && (!isConnected || isAwaitingReconnectLiveFrame)) {
          handleAutoReconnecting('handshake_timeout');
        }
      }, RECONNECT_HANDSHAKE_TIMEOUT_MS);

      startRemoteSession(lastSessionRelay || defaultWsUrl, targetRoom, lastSessionPin, true);
    }, delayMs);
  }

  document.getElementById('btnCancelReconnect')?.addEventListener('click', () => {
    isUserInitiatedDisconnect = true;
    stopAutoReconnect();
    disconnect();
  });

  function disconnect() {
    const roomToPurge = currentRoom || currentRoomId || lastSessionRoom || '';
    const prevSessionId = mySessionId;
    stopAutoReconnect();
    stopRestartReconnectPolling();
    stopHostLivenessWatchdog();
    if (pingInitTimerId) {
      clearTimeout(pingInitTimerId);
      pingInitTimerId = null;
    }
    if (pingIntervalId) {
      clearInterval(pingIntervalId);
      pingIntervalId = null;
    }
    setNetworkSyncOverlay(false);
    isAwaitingInitialDisplaySync = false;
    isAwaitingSyncedLiveFrame = false;
    clearInitialSyncUnlockTimer();
    resetClientE2eeSession();
    isConnected = false;

    // Purge saved active session & local session pointers so disconnected sessions never resurrect
    try {
      sessionStorage.removeItem('meikova_active_remote_session');
      if (roomToPurge) {
        sessionStorage.removeItem('meikova_relay_pin_' + roomToPurge);
      }
    } catch (_) {}
    lastSessionRoom = '';
    lastSessionPin = '';
    lastSessionRelay = '';
    mySessionId = null;
    roomSessions = [];

    const btnSessionCfg = document.getElementById('btnOpenSessionConfig');
    if (btnSessionCfg) {
      const span = btnSessionCfg.querySelector('span');
      if (span) span.textContent = t('topbar.session_cfg') || 'Phiên';
    }
    document.getElementById('badgeTelemetry')?.classList.add('hidden');
    document.getElementById('deckTelemetryHost')?.classList.add('hidden');
    document.getElementById('secureDesktopBanner')?.classList.add('hidden');

    if (ws && ws.readyState === WebSocket.OPEN && roomToPurge) {
      try {
        ws.send(JSON.stringify({
          type: 'client_leave',
          room_id: roomToPurge,
          session_id: prevSessionId
        }));
      } catch (_) {}
    }

    resetSessionMetrics();
    resetPerDeviceSessionState();
    updateTerminalStatusBadge();
    currentRoom = null;
    currentRoomId = null;
    currentPin = '';
    if (typeof updateRemoteSessionTabs === 'function') {
      updateRemoteSessionTabs();
    }
    hasAutoEnabledAudio = false;
    hostHasAudioOutput = true;
    updateAudioStreamUi(false);
    stopMicStream();
    if (audioContext && audioContext.state !== 'closed') {
      try { audioContext.suspend(); } catch {}
    }
    nextAudioScheduledTime = 0;
    if (audioWorkletNode && audioWorkletNode.port) {
      try { audioWorkletNode.port.postMessage({ type: 'reset' }); } catch (_) {}
    }
    if (opusAudioDecoder) {
      try { if (opusAudioDecoder.state !== 'closed') opusAudioDecoder.close(); } catch (_) {}
      opusAudioDecoder = null;
      opusConfiguredRate = 0;
      opusConfiguredCh = 0;
    }
    pendingWorkletChunks.length = 0;
    const rvEl = document.getElementById('remoteVideo');
    if (rvEl) {
      try { rvEl.srcObject = null; } catch (_) {}
      rvEl.classList.add('hidden');
    }
    if (lastDecodedBitmap) {
      closeSurfaceObject(lastDecodedBitmap);
      lastDecodedBitmap = null;
    }
    if (pingIntervalId) clearInterval(pingIntervalId);
    hasCompletedInitialSync = false;
    flushClientMediaPipeline();
    updateTransportBadge('hidden', '');
    closeActiveWebSocket();
    stopRecording();
    stopWebcam();
    isCurtainActive = false;
    btnToggleCurtain?.classList.remove('is-curtain-active');
    curtainSvgOff?.classList.remove('hidden');
    curtainSvgOn?.classList.add('hidden');
    isInputBlocked = false;
    btnToggleBlockInput?.classList.remove('btn-active', 'is-locked');
    if (isWhiteboardActive) {
      toggleWhiteboard(false);
    }
    clearWhiteboard();
    if (remoteCanvas && ctx) {
      ctx.clearRect(0, 0, remoteCanvas.width, remoteCanvas.height);
    }
    if (laserCanvas && laserCtx) {
      laserCtx.clearRect(0, 0, laserCanvas.width, laserCanvas.height);
    }
    updateRoStatus();
    remoteOverlaysHiddenAfterFrame = false;
    pendingDeltaQueue.length = 0;
    pendingFrameBlob = null;
    if (typeof releaseAllHeldRemoteInputs === 'function') releaseAllHeldRemoteInputs(false);
    syncRemoteStageOverlays();
    if (window.history && window.history.replaceState) {
      window.history.replaceState({ view: 'dashboard' }, '', '/dashboard');
    }
    switchView('dashboard', true);
    if (authToken && typeof loadDeviceFleet === 'function') {
      loadDeviceFleet(true);
    }
  }

    // --- HOST MASTER CAPABILITIES (Remote Host Config, Emergency Unstick, Unlock Workstation, Telemetry) ---
  function handleTelemetryPulse(msg) {
    if (!msg) return;
    markHostSignalAlive();
    const badge = document.getElementById('badgeTelemetry') || document.getElementById('deckTelemetryHost');
    const cpuEl = document.getElementById('deckCpuLabel');
    const ramEl = document.getElementById('deckRamLabel');
    const dot = document.getElementById('telemetryStatusDot') || badge?.querySelector('.telemetry-dot');
    if (badge) badge.classList.remove('hidden');
    const cpuVal = Math.round(msg.cpu_percent || 0);
    const ramVal = Math.round(msg.ram_percent || 0);
    if (cpuEl) cpuEl.textContent = `CPU ${cpuVal}%`;
    if (ramEl) ramEl.textContent = `RAM ${ramVal}%`;

    if (dot) {
      if (cpuVal >= 90 || ramVal >= 90) {
        dot.style.background = '#EF4444';
        dot.style.boxShadow = '0 0 8px #EF4444';
      } else if (cpuVal >= 70 || ramVal >= 70) {
        dot.style.background = '#F59E0B';
        dot.style.boxShadow = '0 0 8px #F59E0B';
      } else {
        dot.style.background = 'var(--accent, #83E8AC)';
        dot.style.boxShadow = '0 0 8px var(--accent, #83E8AC)';
      }
    }

    const modalTelemText = document.getElementById('hostModalTelemetryText');
    if (modalTelemText) {
      modalTelemText.textContent = `CPU: ${cpuVal}% · RAM: ${ramVal}%`;
    }
  }


  btnDisconnect.addEventListener('click', () => {
    document.getElementById('badgeTelemetry')?.classList.add('hidden');
    document.getElementById('deckTelemetryHost')?.classList.add('hidden');

    isUserInitiatedDisconnect = true;
    try { sessionStorage.removeItem('meikova_active_remote_session'); } catch (_) {}
    if (ws && ws.readyState === WebSocket.OPEN && currentRoom) {
      try {
        ws.send(JSON.stringify({
          type: 'client_leave',
          room_id: currentRoom,
          session_id: mySessionId
        }));
      } catch (_) {}
    }
    stopAutoReconnect();
    disconnect();
  });

  function startPingLoop(initialDelayMs = 450) {
    if (pingInitTimerId) {
      clearTimeout(pingInitTimerId);
      pingInitTimerId = null;
    }
    if (pingIntervalId) clearInterval(pingIntervalId);
    const delay = Math.max(150, Number(initialDelayMs) || 450);
    // Measure an accurate baseline RTT shortly after connect/reconnect settles (skip while hidden to avoid throttled RTT!)
    pingInitTimerId = setTimeout(() => {
      pingInitTimerId = null;
      if (isConnected && !document.hidden && ws && ws.readyState === WebSocket.OPEN) {
        lastPingSend = performance.now();
        try { ws.send(JSON.stringify({ type: 'ping', ts: Math.round(lastPingSend) })); } catch (_) {}
      }
    }, delay);
    pingIntervalId = setInterval(() => {
      const nowTick = performance.now();
      if (!document.hidden && ws && ws.readyState === WebSocket.OPEN) {
        lastPingSend = nowTick;
        ws.send(JSON.stringify({ type: 'ping', ts: Math.round(lastPingSend) }));
      }
      if (isConnected && !isAwaitingReconnectLiveFrame && nowTick >= postReconnectGraceUntil && !document.hidden && (nowTick - lastFpsUpdate) > 2500) {
        if (metricFps) metricFps.textContent = '0';
      }
    }, 2000);
  }

  function updatePixelIndicator() {
    if (!pixelIndicatorBadge || !pixelIndicatorText) return;
    const isActuallyNative1to1 = (!isFitMode && qualitySelector && qualitySelector.value === 'native_1to1');
    if (isActuallyNative1to1) {
      pixelIndicatorText.textContent = `1:1 PIXEL-PERFECT (${hostResolution.width}x${hostResolution.height})`;
      pixelIndicatorBadge.classList.remove('hidden');
    } else {
      pixelIndicatorBadge.classList.add('hidden');
    }
  }

  function fitCanvasToViewport() {
    if (!remoteCanvas || !remoteSection) return;
    if (!isFitMode) {
      remoteCanvas.style.width = '';
      remoteCanvas.style.height = '';
      if (laserCanvas) {
        laserCanvas.style.width = '';
        laserCanvas.style.height = '';
      }
      if (whiteboardCanvas) {
        whiteboardCanvas.style.width = '';
        whiteboardCanvas.style.height = '';
      }
      return;
    }
    const topReserved = 0; // Overlay deck directly on top of screen without shrinking viewport
    const containerW = remoteSection.clientWidth;
    const containerH = Math.max(100, remoteSection.clientHeight);
    if (!containerW || !containerH || !hostResolution.width || !hostResolution.height) return;

    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const scaleFactor = Math.min(containerW / hostResolution.width, containerH / hostResolution.height);
    let displayW = Math.round(hostResolution.width * scaleFactor);
    let displayH = Math.round(hostResolution.height * scaleFactor);

    // Physical-DPR 1:1 snap on HiDPI desktops: when Host resolution matches CSS * DPR closely,
    // snap CSS dimensions to exact hostW / dpr so 1 canvas pixel aligns 1:1 to 1 LCD pixel (zero blur!).
    if (dpr > 1.05 && scaleFactor < 1.0) {
      const exactCssW = hostResolution.width / dpr;
      const exactCssH = hostResolution.height / dpr;
      if (exactCssW <= containerW + 1 && exactCssH <= containerH + 1) {
        displayW = Math.round(exactCssW);
        displayH = Math.round(exactCssH);
      }
    }

    remoteCanvas.style.width = `${displayW}px`;
    remoteCanvas.style.height = `${displayH}px`;
    if (ctx) {
      const physRatio = (displayW * dpr) / Math.max(1, hostResolution.width);
      const isPhysical1to1 = Math.abs(physRatio - 1.0) < 0.015;
      ctx.imageSmoothingEnabled = !isPhysical1to1;
      ctx.imageSmoothingQuality = isPhysical1to1 ? 'low' : 'high';
    }
    if (laserCanvas) {
      laserCanvas.style.width = `${displayW}px`;
      laserCanvas.style.height = `${displayH}px`;
    }
    if (whiteboardCanvas) {
      whiteboardCanvas.style.width = `${displayW}px`;
      whiteboardCanvas.style.height = `${displayH}px`;
    }
  }

  let userSelectedResolutionLabel = null;
  let isNativeResolutionSelected = false;
  let isResolutionSwitching = false;
  let resolutionSwitchTimeout = null;

  function updateHostResolution(w, h, fromStreamFrame = false) {
    hostResolution.width = w;
    hostResolution.height = h;
    remoteCanvas.width = w;
    remoteCanvas.height = h;
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
    }
    laserCanvas.width = w;
    laserCanvas.height = h;
    if (whiteboardCanvas) {
      whiteboardCanvas.width = w;
      whiteboardCanvas.height = h;
      if (typeof redrawWhiteboard === 'function') redrawWhiteboard();
    }
    metricRes.textContent = `${w}x${h}`;
    if (typeof updateResolutionUi === 'function') {
      if (isNativeResolutionSelected) {
        updateResolutionUi(0, 0, 'GỐC');
      } else if (!fromStreamFrame || !userSelectedResolutionLabel) {
        updateResolutionUi(w, h, userSelectedResolutionLabel || undefined);
      }
    }
    updatePixelIndicator();
    fitCanvasToViewport();
  }

  function setDisplayScaleMode(fit) {
    isFitMode = fit;
    remoteSection.classList.toggle('fit-mode', isFitMode);
    document.getElementById('scaleSvgFit')?.classList.toggle('hidden', !isFitMode);
    document.getElementById('scaleSvg1to1')?.classList.toggle('hidden', isFitMode);
    scale = 1.0;
    panX = 0;
    panY = 0;
    applyCanvasTransform();
    updatePixelIndicator();
    fitCanvasToViewport();
  }

  let _cachedDisplayEstHz = 0;

  function detectClientDisplayCapabilities() {
    return new Promise((resolve) => {
      const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
                             (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
                             window.innerWidth <= 1024;
      const dpr = isMobileDevice ? 1 : (window.devicePixelRatio || 1);
      const screenW = Math.round((isMobileDevice ? window.innerWidth : window.screen.width) * dpr);
      const screenH = Math.round((isMobileDevice ? window.innerHeight : window.screen.height) * dpr);
      const viewW = Math.round(window.innerWidth * dpr);
      const viewH = Math.round(window.innerHeight * dpr);

      // Reuse already-measured monitor refresh rate so reconnect sync_display_profile fires in 0ms
      // (eliminates the 150-250ms raw-MJPEG TCP slow-start flood while awaiting rAF probing!)
      if (_cachedDisplayEstHz > 0) {
        resolve({ screenW, screenH, viewW, viewH, dpr, estHz: _cachedDisplayEstHz, isMobileDevice });
        return;
      }

      let frames = 0;
      let start = performance.now();
      let settled = false;
      const finish = (estHz) => {
        if (settled) return;
        settled = true;
        _cachedDisplayEstHz = estHz;
        resolve({ screenW, screenH, viewW, viewH, dpr, estHz, isMobileDevice });
      };
      // Safety fallback if opened in a background tab where requestAnimationFrame is paused
      const bgTimer = setTimeout(() => finish(60), 200);
      function check(ts) {
        if (settled) return;
        frames++;
        if (ts - start >= 85) {
          clearTimeout(bgTimer);
          const fps = Math.round((frames * 1000) / (ts - start));
          let estHz = Math.max(60, fps);
          if (fps >= 300) estHz = 360;
          else if (fps >= 200) estHz = 240;
          else if (fps >= 155) estHz = 165;
          else if (fps >= 130) estHz = 144;
          else if (fps >= 105) estHz = 120;
          else if (fps >= 80) estHz = 90;
          else if (fps >= 68) estHz = 75;
          finish(estHz);
        } else {
          requestAnimationFrame(check);
        }
      }
      requestAnimationFrame(check);
    });
  }

  let remoteOverlaysHiddenAfterFrame = false;
  let hasCompletedInitialSync = false;
  let activeVideoCodecLabel = '';
  let activeTransportMode = 'relay';
  let hasExplicitFpsOverride = false;
  try {
    hasExplicitFpsOverride = localStorage.getItem('meikova_fps_explicit') === '1';
  } catch (_) {}

  let _cachedWebCodecsCaps = null;
  let _cachedServerIceServers = null;
  async function fetchServerIceServers() {
    if (_cachedServerIceServers) return _cachedServerIceServers;
    try {
      const resp = await fetch('/api/ice-config', { credentials: 'same-origin' });
      if (resp.ok) {
        const data = await resp.json();
        if (data && Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          _cachedServerIceServers = data.iceServers;
          return _cachedServerIceServers;
        }
      }
    } catch (_) {}
    return null;
  }

  async function detectWebCodecsCapabilities() {
    if (_cachedWebCodecsCaps) return _cachedWebCodecsCaps;
    const result = { h264: false, vp8: false, hevc: false, audioOpus: false };
    if (typeof VideoDecoder === 'function' && typeof VideoDecoder.isConfigSupported === 'function') {
      try {
        const h264Res = await VideoDecoder.isConfigSupported({ codec: 'avc1.42C028', optimizeForLatency: true });
        result.h264 = Boolean(h264Res && h264Res.supported);
      } catch (_) {}
      try {
        const vp8Res = await VideoDecoder.isConfigSupported({ codec: 'vp8', optimizeForLatency: true });
        result.vp8 = Boolean(vp8Res && vp8Res.supported);
      } catch (_) {}
      try {
        const hevcRes = await VideoDecoder.isConfigSupported({ codec: 'hev1.1.6.L120.90', optimizeForLatency: true });
        result.hevc = Boolean(hevcRes && hevcRes.supported);
      } catch (_) {}
    }
    if (typeof AudioDecoder === 'function' && typeof AudioDecoder.isConfigSupported === 'function') {
      try {
        const opusRes = await AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
        result.audioOpus = Boolean(opusRes && opusRes.supported);
      } catch (_) {}
    }
    _cachedWebCodecsCaps = result;
    return result;
  }

  function updateTransportBadge(mode, codecLbl = '') {
    activeTransportMode = mode || 'relay';
    if (codecLbl !== undefined) activeVideoCodecLabel = codecLbl || '';
    const el = document.getElementById('transportBadge');
    if (!el) return;
    if (mode === 'hidden') {
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden', 'transport-badge--p2p', 'transport-badge--relay');
    el.classList.add(mode === 'p2p' ? 'transport-badge--p2p' : 'transport-badge--relay');
    const baseTxt = mode === 'p2p' ? 'P2P DIRECT' : 'RELAY';
    const e2eeTag = (activeE2eeSession && activeE2eeSession.sas) ? `E2EE ${activeE2eeSession.sas}` : '';
    const parts = [baseTxt];
    if (e2eeTag) parts.push(e2eeTag);
    if (activeVideoCodecLabel) parts.push(activeVideoCodecLabel);
    el.textContent = parts.join(' · ');
    if (e2eeTag) {
      el.title = `Zero-Knowledge E2EE AES-256-GCM (SAS: ${activeE2eeSession.sas})`;
    }
  }

  async function syncDisplayProfileWithHost(silent = false, opts = {}) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (!silent) showToast(t('toast.not_connected'), 'info');
      return;
    }
    const targetWs = ws;
    const syncEpoch = streamSessionEpoch;
    const isReconnSync = Boolean((opts && opts.isReconnect) || isAutoReconnecting);
    const pairKey = `${getActiveUserScopeId()}::${getCanonicalDeviceKey(currentRoom || currentRoomId, activeHostMachineId)}`;
    const shouldFetchPair = Boolean(silent && pairKey && activePairSettingsLoadedForKey !== pairKey);
    const [cap, wcCaps, serverIce, pairRes, e2eeHs] = await Promise.all([
      detectClientDisplayCapabilities(),
      detectWebCodecsCapabilities(),
      fetchServerIceServers(),
      shouldFetchPair
        ? fetchPairSettingsForDevice(currentRoom || currentRoomId, activeHostMachineId)
        : Promise.resolve(null),
      prepareClientE2eeHandshake(),
    ]);
    if (targetWs !== ws || syncEpoch !== streamSessionEpoch || !ws || ws.readyState !== WebSocket.OPEN) {
      return;
    }

    // Apply per-(User, Device) remembered settings BEFORE sending sync_display_profile so Host negotiates
    // directly into this user's saved profile for THIS specific device without leaking settings across devices.
    let restoreAudioFromSaved = false;
    let restoreMonitorId = null;
    let restoreResolution = null;
    if (shouldFetchPair) {
      activePairSettingsLoadedForKey = pairKey;
      isApplyingSavedPairSettings = true;
      try {
        if (pairRes && pairRes.found && pairRes.settings) {
          const s = pairRes.settings;
          activePairSettings = { ...s };
          if (s.hasManualQuality && s.qualityPreset && s.qualityPreset !== 'auto_sync') {
            hasUserManuallySelectedQuality = true;
            if (qualitySelector) qualitySelector.value = s.qualityPreset;
            updateQualityMenuUI(s.qualityPreset);
          } else {
            hasUserManuallySelectedQuality = false;
            if (qualitySelector) qualitySelector.value = 'auto_sync';
            updateQualityMenuUI('auto_sync');
          }
          if (s.hasExplicitFps && typeof s.fpsLimit === 'number') {
            hasExplicitFpsOverride = true;
            syncFpsLimitUI(s.fpsLimit);
          } else {
            hasExplicitFpsOverride = false;
            syncFpsLimitUI(0);
          }
          if (s.streamMode) {
            updateStreamModeUI(s.streamMode);
          } else {
            updateStreamModeUI('adaptive_vfr');
          }
          if (s.colorFilter) {
            updateColorFilterUI(s.colorFilter);
            try { targetWs.send(JSON.stringify({ type: 'set_color_filter', color_filter: s.colorFilter })); } catch (_) {}
          } else {
            updateColorFilterUI('normal');
          }
          if (typeof s.fitMode === 'boolean') {
            savedPairFitMode = s.fitMode;
          } else {
            savedPairFitMode = null;
          }
          if (typeof s.autoLockOnDisconnect === 'boolean') {
            isAutoLockDisconnectEnabled = s.autoLockOnDisconnect;
            document.getElementById('badgeAutoLockActive')?.classList.toggle('hidden', !isAutoLockDisconnectEnabled);
            const chkAl = document.getElementById('chkHostAutoLock');
            if (chkAl) chkAl.checked = isAutoLockDisconnectEnabled;
            try { targetWs.send(JSON.stringify({ type: 'set_auto_lock_disconnect', enabled: isAutoLockDisconnectEnabled })); } catch (_) {}
          }
          if (typeof s.monitorId === 'number' && s.monitorId >= 0) {
            restoreMonitorId = s.monitorId;
          }
          if (typeof s.resolutionWidth === 'number' && typeof s.resolutionHeight === 'number' && s.resolutionWidth > 0 && s.resolutionHeight > 0) {
            restoreResolution = { w: s.resolutionWidth, h: s.resolutionHeight, label: s.resolutionLabel || '' };
          }
          if (s.audioEnabled === true) {
            restoreAudioFromSaved = true;
          }
        } else {
          // Brand-new (User, Device) pair: start from clean Auto-Sync defaults so other devices' settings never bleed over
          activePairSettings = {};
          savedPairFitMode = null;
          hasUserManuallySelectedQuality = false;
          hasExplicitFpsOverride = false;
          if (qualitySelector) qualitySelector.value = 'auto_sync';
          updateQualityMenuUI('auto_sync');
          syncFpsLimitUI(0);
          updateStreamModeUI('adaptive_vfr');
          updateColorFilterUI('normal');
        }
      } finally {
        isApplyingSavedPairSettings = false;
      }
    }

    if (!silent) {
      showToast(t('toast.screen_analyzing', { info: `${cap.screenW}x${cap.screenH} @ ${cap.estHz}Hz` }), 'info');
    }
    const payload = {
      type: 'sync_display_profile',
      client_w: cap.screenW,
      client_h: cap.screenH,
      client_dpr: cap.dpr,
      client_fps: cap.estHz,
      viewport_w: cap.viewW,
      viewport_h: cap.viewH,
      is_mobile: cap.isMobileDevice,
      is_reconnect: isReconnSync,
      stream_mode: currentStreamMode,
      ice_servers: serverIce || undefined,
      e2ee_client_pub: e2eeHs ? e2eeHs.clientPubB64 : undefined,
      e2ee_client_salt: e2eeHs ? e2eeHs.clientSaltB64 : undefined,
      capabilities: {
        delta_rects: true,
        native_cursor: !cap.isMobileDevice,
        webcodecs_h264: Boolean(wcCaps.h264),
        webcodecs_vp8: Boolean(wcCaps.vp8),
        webcodecs_hevc: Boolean(wcCaps.hevc),
        webrtc_p2p: typeof RTCPeerConnection === 'function',
        webrtc_rtp: false,
        audio_opus: Boolean(wcCaps.audioOpus),
        binary_input: true,
        e2ee_p256_gcm: Boolean(e2eeHs)
      }
    };
    if (hasUserManuallySelectedQuality && qualitySelector && qualitySelector.value && qualitySelector.value !== 'auto_sync') {
      payload.preferred_preset = qualitySelector.value;
    }
    if (hasExplicitFpsOverride) {
      const isUncapped = !currentFpsLimit || currentFpsLimit <= 0;
      payload.fps_limit = isUncapped ? 0 : currentFpsLimit;
      payload.uncapped = isUncapped;
    }
    targetWs.send(JSON.stringify(payload));
    if (restoreMonitorId !== null && Array.isArray(hostMonitors) && hostMonitors.length > 1) {
      const validMon = restoreMonitorId === 0 || hostMonitors.some(m => Number(m.id) === restoreMonitorId);
      if (validMon) {
        updateMonitorMenuUI(restoreMonitorId);
        try { targetWs.send(JSON.stringify({ type: 'switch_monitor', monitor_id: restoreMonitorId })); } catch (_) {}
      }
    }
    if (restoreResolution && (restoreResolution.w !== hostResolution.width || restoreResolution.h !== hostResolution.height)) {
      userSelectedResolutionLabel = restoreResolution.label || mapResolutionToTierTag(restoreResolution.w, restoreResolution.h, '');
      updateResolutionUi(restoreResolution.w, restoreResolution.h, userSelectedResolutionLabel);
      try {
        targetWs.send(JSON.stringify({ type: 'set_screen_resolution', width: restoreResolution.w, height: restoreResolution.h }));
      } catch (_) {}
    }
    // Re-enable Host audio stream cleanly after reconnect or when saved ON for this (User, Device) pair
    if ((isReconnSync && isAudioStreaming) || (restoreAudioFromSaved && hostHasAudioOutput)) {
      try {
        if (restoreAudioFromSaved && !isAudioStreaming) {
          initAudioContext();
          updateAudioStreamUi(true);
        }
        targetWs.send(JSON.stringify({ type: 'audio_stream_toggle', enabled: true }));
      } catch (_) {}
    }
  }

  async function handleDisplayProfileMatched(msg) {
    if (msg && msg.e2ee && msg.e2ee.host_pub && msg.e2ee.host_salt) {
      e2eeFinalizePromise = finalizeClientE2eeSession(msg.e2ee, currentRoom || currentRoomId, currentPin || lastSessionPin);
      await e2eeFinalizePromise;
    }
    const recommended = msg.recommended_preset || 'crisp_hd';
    if (!hasUserManuallySelectedQuality || (qualitySelector && qualitySelector.value === 'auto_sync')) {
      if (qualitySelector) qualitySelector.value = recommended;
      updateQualityMenuUI(recommended);
    }

    const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
                           (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
                           window.innerWidth <= 1024;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const hostW = (msg.host_res && msg.host_res[0]) || hostResolution.width;
    const hostH = (msg.host_res && msg.host_res[1]) || hostResolution.height;
    const fitsViewportExactly = (hostW <= Math.round((window.innerWidth || 1920) * dpr)) &&
                                (hostH <= Math.round((window.innerHeight || 1080) * dpr));

    if (isMobileDevice) {
      // Mobile touch screens must ALWAYS stay fitted to the viewport
      setDisplayScaleMode(true);
    } else if (typeof savedPairFitMode === 'boolean') {
      setDisplayScaleMode(savedPairFitMode);
    } else if (recommended === 'native_1to1' && msg.suggested_scale === '1to1' && fitsViewportExactly && dpr <= 1.05) {
      setDisplayScaleMode(false);
    } else {
      setDisplayScaleMode(true);
    }

    if (msg.video_codec) {
      const shortCodec = String(msg.video_codec).includes('vpx') ? 'VP8+4:4:4' : 'H.264+4:4:4';
      updateTransportBadge(activeTransportMode, shortCodec);
    } else {
      updateTransportBadge(activeTransportMode, '4:4:4');
    }

    const labelMap = {
      'native_1to1': '1:1 Chuẩn gốc (4:4:4 Pixel-Perfect)',
      'ultra_120': '120 FPS Siêu mượt',
      'crisp_2k_4k': '2K/4K Cực nét',
      'speed_60': currentFpsLimit > 0 ? `${currentFpsLimit} FPS Mượt mà` : 'MAX FPS (Uncapped)',
      'crisp_hd': 'HD Siêu nét (60+ FPS)',
      'balanced': '30 FPS Cân bằng',
      'grayscale': 'Tiết kiệm băng thông'
    };
    const label = labelMap[recommended] || recommended;
    showToast(t('toast.profile_matched', { host_res: `${msg.host_res[0]}x${msg.host_res[1]}`, client_res: `${msg.client_res[0]}x${msg.client_res[1]}`, fps: msg.client_fps, label: label }), 'success');

    // Display profile & codec negotiation just finished on Host; reveal screen cleanly on the very next
    // post-sync live frame (with a short fallback timer in case Host screen is static/already painted).
    if (isAwaitingInitialDisplaySync) {
      isAwaitingInitialDisplaySync = false;
      clearInitialSyncUnlockTimer();
      const postSyncEpoch = streamSessionEpoch;
      initialSyncUnlockTimer = setTimeout(() => {
        initialSyncUnlockTimer = null;
        if (postSyncEpoch !== streamSessionEpoch || !isConnected) return;
        if (isAwaitingSyncedLiveFrame) {
          isAwaitingSyncedLiveFrame = false;
          remoteOverlaysHiddenAfterFrame = true;
          frameCount = 0;
          smoothedDisplayFps = 0;
          lastFpsUpdate = performance.now();
          setConnectingOverlayMode('default');
          syncRemoteStageOverlays();
          const targetRoom = currentRoom || lastSessionRoom || 'ROOM';
          roStatus.textContent = `${targetRoom} // ${t('ro.connected')}`;
          updateRoStatus();
          if (isAutoReconnecting && isAwaitingReconnectLiveFrame) {
            markHostSignalAlive(true);
          }
        }
      }, 1500);
    }
  }

  let pendingFrameBlob = null;
  let pendingDeltaQueue = [];
  let isFrameRendering = false;
  let lastDecodedBitmap = null;
  let lastDecodedBlobSize = -1;
  let lastDecodedSig = '';
  let lastRealFrameRxTime = performance.now();
  let lastUserInputTime = 0;
  let lastKeyframeRequestTime = 0;
  let isNetworkSyncOverlayVisible = false;

  // --- VSYNC COMPOSITOR, WEBCODECS (MKV1) & WEBRTC P2P (MKC1) STATE ---
  let pendingVSyncSurface = null;   // ImageBitmap | VideoFrame awaiting next animation frame
  let pendingVSyncDeltas = [];      // Decoded MKD1 rect groups awaiting next animation frame
  let vsyncRafId = 0;
  let vsyncPendingAckCount = 0;
  let lastDirectPaintTs = 0;

  let p2pPeerConnection = null;
  let webrtcMediaChannel = null;
  let webrtcRelMediaChannel = null;
  let webrtcCtrlChannel = null;
  const p2pFragmentMap = new Map();

  let videoDecoder = null;
  let videoDecoderLastKey = '';
  let videoDecoderLastCodec = 'avc1.42C028';
  let videoDecoderAwaitingKf = true;
  let videoDecoderBroken = false;
  let videoDecoderErrorCount = 0;
  let lastVideoKfReqMs = 0;

  const _mki1Scratch = new ArrayBuffer(14);
  const _mki1View = new DataView(_mki1Scratch);
  _mki1View.setUint8(0, 0x4D); // M
  _mki1View.setUint8(1, 0x4B); // K
  _mki1View.setUint8(2, 0x49); // I
  _mki1View.setUint8(3, 0x31); // 1

  function isP2PCtrlUsable() {
    return Boolean(
      p2pPeerConnection &&
      p2pPeerConnection.connectionState === 'connected' &&
      webrtcCtrlChannel &&
      webrtcCtrlChannel.readyState === 'open' &&
      (webrtcCtrlChannel.bufferedAmount || 0) < 65536
    );
  }

  const REMOTE_USER_INPUT_TYPES = new Set([
    'mouse_move', 'mouse_down', 'mouse_up', 'mouse_wheel', 'mouse_hwheel',
    'mouse_dblclick', 'key_down', 'key_up', 'text_input', 'hotkey', 'system_hotkey'
  ]);

  function sendBinaryInput(evCode, flagsBtn, nx = 0, ny = 0, dx = 0, dy = 0) {
    if (!isRemoteInputReady()) return false;
    recordUserActivity();
    _mki1View.setUint8(4, evCode & 0xFF);
    _mki1View.setUint8(5, flagsBtn & 0xFF);
    _mki1View.setUint16(6, Math.max(0, Math.min(65535, Math.round(nx * 65535))), false);
    _mki1View.setUint16(8, Math.max(0, Math.min(65535, Math.round(ny * 65535))), false);
    _mki1View.setInt16(10, Math.max(-32768, Math.min(32767, Math.round(dx))), false);
    _mki1View.setInt16(12, Math.max(-32768, Math.min(32767, Math.round(dy))), false);
    const packet = _mki1Scratch.slice(0);
    const deliverBin = (wirePkt) => {
      if (!wirePkt) return;
      if (isP2PCtrlUsable()) {
        try {
          webrtcCtrlChannel.send(wirePkt);
          return;
        } catch (_) {}
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(wirePkt); } catch (_) {}
      }
    };
    if (activeE2eeSession) {
      const sendEpoch = streamSessionEpoch;
      e2eeTxChain = e2eeTxChain
        .then(() => (sendEpoch === streamSessionEpoch && activeE2eeSession ? encryptClientBinaryMke1(packet, 0x08) : null))
        .then((encPkt) => { if (encPkt && sendEpoch === streamSessionEpoch) deliverBin(encPkt); })
        .catch(() => {});
      return true;
    }
    deliverBin(packet);
    return true;
  }

  function sendFastControl(payloadObj) {
    if (!payloadObj) return false;
    if (typeof payloadObj === 'object' && REMOTE_USER_INPUT_TYPES.has(payloadObj.type) && !isRemoteInputReady()) {
      return false;
    }
    const deliverText = (wireStr) => {
      if (!wireStr) return;
      if (isP2PCtrlUsable()) {
        try {
          webrtcCtrlChannel.send(wireStr);
          return;
        } catch (_) {}
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(wireStr); } catch (_) {}
      }
    };
    if (activeE2eeSession && typeof payloadObj === 'object' && E2EE_SENSITIVE_C2H_TYPES.has(payloadObj.type)) {
      const sendEpoch = streamSessionEpoch;
      e2eeTxChain = e2eeTxChain
        .then(() => (sendEpoch === streamSessionEpoch && activeE2eeSession ? encryptClientJsonE2ee(payloadObj) : null))
        .then((encStr) => { if (encStr && sendEpoch === streamSessionEpoch) deliverText(encStr); })
        .catch(() => {});
      return true;
    }
    const raw = typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj);
    deliverText(raw);
    return true;
  }

  function closeSurfaceObject(surface) {
    if (surface && typeof surface.close === 'function') {
      try { surface.close(); } catch (_) {}
    }
  }

  function cancelPendingVSyncPaint() {
    if (vsyncRafId) {
      cancelAnimationFrame(vsyncRafId);
      vsyncRafId = 0;
    }
    closeSurfaceObject(pendingVSyncSurface);
    pendingVSyncSurface = null;
    for (const grp of pendingVSyncDeltas) {
      if (grp && grp.decoded) {
        grp.decoded.forEach(closeSurfaceObject);
      }
    }
    pendingVSyncDeltas.length = 0;
    vsyncPendingAckCount = 0;
  }

  function flushVSyncPaint() {
    vsyncRafId = 0;
    let paintedAny = false;

    if (pendingVSyncSurface) {
      const surface = pendingVSyncSurface;
      pendingVSyncSurface = null;
      const width = surface.displayWidth || surface.naturalWidth || surface.videoWidth || surface.width || 0;
      const height = surface.displayHeight || surface.naturalHeight || surface.videoHeight || surface.height || 0;

      if (width > 0 && height > 0) {
        if (isGridMode && hostMonitors.length > 1 && monitorTileMap.size > 0) {
          const vx = Math.min(...hostMonitors.map(m => m.rect[0]));
          const vy = Math.min(...hostMonitors.map(m => m.rect[1]));
          hostMonitors.forEach(m => {
            const tileItem = monitorTileMap.get(m.id);
            if (tileItem) {
              const sx = Math.max(0, m.rect[0] - vx);
              const sy = Math.max(0, m.rect[1] - vy);
              const sw = Math.max(1, m.rect[2] - m.rect[0]);
              const sh = Math.max(1, m.rect[3] - m.rect[1]);
              if (tileItem.canvas.width !== sw || tileItem.canvas.height !== sh) {
                tileItem.canvas.width = sw;
                tileItem.canvas.height = sh;
              }
              tileItem.ctx.drawImage(surface, sx, sy, sw, sh, 0, 0, sw, sh);
            }
          });
        } else {
          if (remoteCanvas.width !== width || remoteCanvas.height !== height) {
            updateHostResolution(width, height, true);
          }
          ctx.drawImage(surface, 0, 0);
        }
        paintedAny = true;
        // Reveal canvas and unlock user input ONLY after optimal display sync has completed
        if (!isAwaitingInitialDisplaySync) {
          if (isAwaitingSyncedLiveFrame) {
            isAwaitingSyncedLiveFrame = false;
            clearInitialSyncUnlockTimer();
            frameCount = 0;
            smoothedDisplayFps = 0;
            lastFpsUpdate = performance.now();
            setConnectingOverlayMode('default');
            const targetRoom = currentRoom || lastSessionRoom || 'ROOM';
            roStatus.textContent = `${targetRoom} // ${t('ro.connected')}`;
            updateRoStatus();
          }
          if (!remoteOverlaysHiddenAfterFrame) {
            remoteOverlaysHiddenAfterFrame = true;
            syncRemoteStageOverlays();
          }
          // Confirm reconnect only after display sync finished and a genuine fresh post-sync full frame is painted
          markHostSignalAlive(true);
        }
      }

      if (lastDecodedBitmap && lastDecodedBitmap !== surface) {
        closeSurfaceObject(lastDecodedBitmap);
      }
      if (typeof VideoFrame !== 'undefined' && surface instanceof VideoFrame) {
        closeSurfaceObject(surface);
        lastDecodedBitmap = null;
      } else {
        lastDecodedBitmap = surface;
      }
    }

    if (pendingVSyncDeltas.length > 0) {
      const batches = pendingVSyncDeltas.splice(0, pendingVSyncDeltas.length);
      for (const batch of batches) {
        const { fullW, fullH, rects, decoded } = batch;
        if (remoteCanvas.width !== fullW || remoteCanvas.height !== fullH) {
          updateHostResolution(fullW, fullH, true);
        }
        if (isGridMode && hostMonitors.length > 1 && monitorTileMap.size > 0) {
          const vx = Math.min(...hostMonitors.map(m => m.rect[0]));
          const vy = Math.min(...hostMonitors.map(m => m.rect[1]));
          for (let i = 0; i < rects.length; i++) {
            const r = rects[i];
            const bmp = decoded[i];
            ctx.drawImage(bmp, r.x, r.y);
            hostMonitors.forEach(m => {
              const tileItem = monitorTileMap.get(m.id);
              if (!tileItem) return;
              const sx = Math.max(0, m.rect[0] - vx);
              const sy = Math.max(0, m.rect[1] - vy);
              const sw = Math.max(1, m.rect[2] - m.rect[0]);
              const sh = Math.max(1, m.rect[3] - m.rect[1]);
              const ix0 = Math.max(r.x, sx);
              const iy0 = Math.max(r.y, sy);
              const ix1 = Math.min(r.x + r.w, sx + sw);
              const iy1 = Math.min(r.y + r.h, sy + sh);
              if (ix1 > ix0 && iy1 > iy0) {
                if (tileItem.canvas.width !== sw || tileItem.canvas.height !== sh) {
                  tileItem.canvas.width = sw;
                  tileItem.canvas.height = sh;
                }
                tileItem.ctx.drawImage(bmp, ix0 - r.x, iy0 - r.y, ix1 - ix0, iy1 - iy0, ix0 - sx, iy0 - sy, ix1 - ix0, iy1 - iy0);
              }
            });
            closeSurfaceObject(bmp);
          }
        } else {
          for (let i = 0; i < rects.length; i++) {
            const r = rects[i];
            const bmp = decoded[i];
            ctx.drawImage(bmp, r.x, r.y);
            closeSurfaceObject(bmp);
          }
          if (!isAwaitingInitialDisplaySync && !isAwaitingSyncedLiveFrame && !remoteOverlaysHiddenAfterFrame) {
            remoteOverlaysHiddenAfterFrame = true;
            syncRemoteStageOverlays();
          }
        }
        paintedAny = true;
      }
    }

    if (paintedAny) {
      lastAcceptedFrameTickTime = performance.now();
      recordRenderedFrameTick();
    }

    const ackCount = Math.min(8, vsyncPendingAckCount);
    vsyncPendingAckCount = 0;
    for (let i = 0; i < ackCount; i++) {
      sendFastControl({ type: 'frame_ack', ts: Date.now() });
    }
  }

  function scheduleVSyncPaint(incrementAck = true) {
    if (incrementAck) vsyncPendingAckCount = Math.min(8, vsyncPendingAckCount + 1);
    if (!vsyncRafId) {
      vsyncRafId = requestAnimationFrame(flushVSyncPaint);
    }
  }

  function enqueueReadyFullSurface(surface, incrementAck = true) {
    if (pendingVSyncSurface && pendingVSyncSurface !== surface) {
      closeSurfaceObject(pendingVSyncSurface);
    }
    pendingVSyncSurface = surface;
    // A newer full frame supersedes any queued delta patches
    if (pendingVSyncDeltas.length > 0) {
      const oldBatches = pendingVSyncDeltas.splice(0, pendingVSyncDeltas.length);
      for (const grp of oldBatches) {
        if (grp && grp.decoded) grp.decoded.forEach(closeSurfaceObject);
      }
    }
    // Send frame_ack immediately on decode completion (decoupled from 16.6ms rAF wait!)
    if (incrementAck) {
      sendFastControl({ type: 'frame_ack', ts: Date.now() });
    }
    // Zero-wait direct paint on desynchronized 2D canvas shaves up to 16.6ms of rAF wait per VideoFrame,
    // and guarantees reconnect live-frame confirmation even when document.hidden pauses requestAnimationFrame!
    const nowPaint = performance.now();
    const forceDirectPaint = isAwaitingReconnectLiveFrame || isAwaitingInitialDisplaySync || isAwaitingSyncedLiveFrame || document.hidden ||
      (typeof VideoFrame !== 'undefined' && surface instanceof VideoFrame && (nowPaint - lastDirectPaintTs) >= 1.5);
    if (forceDirectPaint) {
      lastDirectPaintTs = nowPaint;
      if (vsyncRafId) {
        cancelAnimationFrame(vsyncRafId);
        vsyncRafId = 0;
      }
      flushVSyncPaint();
      return;
    }
    scheduleVSyncPaint(false);
  }

  function resetVideoDecoderState() {
    if (videoDecoder) {
      try {
        if (videoDecoder.state !== 'closed') videoDecoder.close();
      } catch (_) {}
      videoDecoder = null;
    }
    videoDecoderLastKey = '';
    videoDecoderLastCodec = 'avc1.42C028';
    videoDecoderAwaitingKf = true;
    videoDecoderBroken = false;
    videoDecoderErrorCount = 0;
    lastVideoKfReqMs = 0;
  }

  function parseAvcCodecFromAnnexB(bytes) {
    for (let i = 0; i < Math.min(bytes.length - 6, 128); i++) {
      let scLen = 0;
      if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) {
        scLen = 4;
      } else if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
        scLen = 3;
      }
      if (scLen > 0) {
        const nalType = bytes[i + scLen] & 0x1F;
        if (nalType === 7 && i + scLen + 3 < bytes.length) {
          const p = bytes[i + scLen + 1].toString(16).padStart(2, '0');
          const c = bytes[i + scLen + 2].toString(16).padStart(2, '0');
          const l = bytes[i + scLen + 3].toString(16).padStart(2, '0');
          // W3C WebCodecs requires lowercase 'avc1.' prefix with uppercase hex profile/constraint/level
          return `avc1.${(p + c + l).toUpperCase()}`;
        }
        i += scLen;
      }
    }
    return 'avc1.42C028';
  }

  function notifyHostVideoCodecFallback(reason = 'decoder_error') {
    videoDecoderBroken = true;
    if (videoDecoder) {
      try {
        if (videoDecoder.state !== 'closed') videoDecoder.close();
      } catch (_) {}
      videoDecoder = null;
    }
    sendFastControl({ type: 'video_codec_fallback', reason, ts: Date.now() });
    sendFastControl({ type: 'request_keyframe', flush: true, ts: Date.now() });
  }

  function handleMKV1VideoPacket(arrayBuf) {
    if (videoDecoderBroken || typeof VideoDecoder !== 'function' || typeof EncodedVideoChunk !== 'function') {
      sendFastControl({ type: 'frame_ack', ts: Date.now() });
      const nowMs = performance.now();
      if (nowMs - lastVideoKfReqMs > 800) {
        lastVideoKfReqMs = nowMs;
        sendFastControl({ type: 'video_codec_fallback', reason: 'unsupported', ts: Date.now() });
        sendFastControl({ type: 'request_keyframe', flush: true, ts: Date.now() });
      }
      return;
    }

    const dv = new DataView(arrayBuf);
    const codecId = dv.getUint8(4);
    const flags = dv.getUint8(5);
    const w = dv.getUint16(6, false);
    const h = dv.getUint16(8, false);
    const seq = dv.getUint32(10, false);
    const isKf = (flags & 0x01) !== 0;
    const payload = new Uint8Array(arrayBuf, 14);
    if (!payload.byteLength) {
      sendFastControl({ type: 'frame_ack', ts: Date.now() });
      return;
    }

    if (!isKf && (videoDecoderAwaitingKf || !videoDecoder || videoDecoder.state !== 'configured')) {
      sendFastControl({ type: 'frame_ack', ts: Date.now() });
      const nowMs = performance.now();
      if (nowMs - lastVideoKfReqMs > 900) {
        lastVideoKfReqMs = nowMs;
        sendFastControl({ type: 'request_keyframe', flush: true, ts: Date.now() });
      }
      return;
    }

    // Backpressure guard: if browser GPU decoder falls behind (>2 queued frames), skip P-frames cleanly & request IDR
    if (!isKf && videoDecoder && videoDecoder.decodeQueueSize >= 3) {
      sendFastControl({ type: 'frame_ack', ts: Date.now() });
      videoDecoderAwaitingKf = true;
      const nowQ = performance.now();
      if (nowQ - lastVideoKfReqMs > 900) {
        lastVideoKfReqMs = nowQ;
        sendFastControl({ type: 'request_keyframe', flush: true, ts: Date.now() });
      }
      return;
    }

    let codecStr = 'avc1.42C028';
    if (codecId === 2) {
      codecStr = 'vp8';
    } else if (codecId === 3) {
      codecStr = 'hev1.1.6.L120.90';
    } else {
      codecStr = isKf ? parseAvcCodecFromAnnexB(payload) : (videoDecoderLastCodec || 'avc1.42C028');
    }
    const cfgKey = `${codecStr}|${w}x${h}`;

    if (!videoDecoder || videoDecoder.state === 'closed') {
      try {
        const decoderEpoch = streamSessionEpoch;
        videoDecoder = new VideoDecoder({
          output: (vFrame) => {
            if (decoderEpoch !== streamSessionEpoch) {
              closeSurfaceObject(vFrame);
              return;
            }
            videoDecoderErrorCount = 0;
            enqueueReadyFullSurface(vFrame, false);
          },
          error: (err) => {
            if (decoderEpoch !== streamSessionEpoch) return;
            console.warn('[MeikovaRelay] WebCodecs VideoDecoder error:', err);
            videoDecoderErrorCount += 1;
            videoDecoderAwaitingKf = true;
            if (videoDecoderErrorCount >= 3) {
              notifyHostVideoCodecFallback(String(err && err.name ? err.name : 'decoder_error'));
              return;
            }
            const nowErr = performance.now();
            if (nowErr - lastVideoKfReqMs > 500) {
              lastVideoKfReqMs = nowErr;
              sendFastControl({ type: 'request_keyframe', flush: true, ts: Date.now() });
            }
          }
        });
      } catch (err) {
        console.warn('[MeikovaRelay] VideoDecoder init unsupported:', err);
        sendFastControl({ type: 'frame_ack', dropped: true, ts: Date.now() });
        notifyHostVideoCodecFallback('init_unsupported');
        return;
      }
    }

    if (videoDecoder.state === 'unconfigured' || (isKf && cfgKey !== videoDecoderLastKey)) {
      try {
        videoDecoder.configure({
          codec: codecStr,
          codedWidth: w,
          codedHeight: h,
          optimizeForLatency: true,
          hardwareAcceleration: 'prefer-hardware',
        });
        videoDecoderLastCodec = codecStr;
        videoDecoderLastKey = cfgKey;
        const liveCodecLbl = codecId === 2 ? 'VP8+4:4:4' : (codecId === 3 ? 'HEVC+4:4:4' : 'H.264+4:4:4');
        if (activeVideoCodecLabel !== liveCodecLbl) {
          updateTransportBadge(activeTransportMode, liveCodecLbl);
        }
      } catch (_) {
        try {
          videoDecoder.configure({ codec: codecStr, optimizeForLatency: true });
          videoDecoderLastCodec = codecStr;
          videoDecoderLastKey = cfgKey;
          const liveCodecLbl = codecId === 2 ? 'VP8+4:4:4' : (codecId === 3 ? 'HEVC+4:4:4' : 'H.264+4:4:4');
          if (activeVideoCodecLabel !== liveCodecLbl) {
            updateTransportBadge(activeTransportMode, liveCodecLbl);
          }
        } catch (cfgErr) {
          console.warn('[MeikovaRelay] VideoDecoder configure failed:', cfgErr);
          sendFastControl({ type: 'frame_ack', dropped: true, ts: Date.now() });
          notifyHostVideoCodecFallback('configure_failed');
          return;
        }
      }
    }

    try {
      if (isKf) videoDecoderAwaitingKf = false;
      const chunk = new EncodedVideoChunk({
        type: isKf ? 'key' : 'delta',
        timestamp: seq * 16667,
        data: payload,
      });
      videoDecoder.decode(chunk);
      // Early ACK right on GPU decode enqueue shaves 3-10ms off Host closed-loop RTT!
      sendFastControl({ type: 'frame_ack', ts: Date.now() });
    } catch (decErr) {
      videoDecoderErrorCount += 1;
      videoDecoderAwaitingKf = true;
      sendFastControl({ type: 'frame_ack', ts: Date.now() });
      if (videoDecoderErrorCount >= 3) {
        notifyHostVideoCodecFallback('decode_throw');
        return;
      }
      const nowDec = performance.now();
      if (nowDec - lastVideoKfReqMs > 500) {
        lastVideoKfReqMs = nowDec;
        sendFastControl({ type: 'request_keyframe', flush: true, ts: Date.now() });
      }
    }
  }

  const pendingRemoteIceCandidates = [];

  function closeWebRTCPeer() {
    p2pFragmentMap.clear();
    pendingRemoteIceCandidates.length = 0;
    for (const ch of [webrtcMediaChannel, webrtcRelMediaChannel, webrtcCtrlChannel]) {
      if (ch) {
        try {
          ch.onopen = null;
          ch.onclose = null;
          ch.onmessage = null;
          ch.onerror = null;
          ch.close();
        } catch (_) {}
      }
    }
    webrtcMediaChannel = null;
    webrtcRelMediaChannel = null;
    webrtcCtrlChannel = null;
    if (p2pPeerConnection) {
      const oldPc = p2pPeerConnection;
      p2pPeerConnection = null;
      try {
        oldPc.onicecandidate = null;
        oldPc.ontrack = null;
        oldPc.onconnectionstatechange = null;
        oldPc.ondatachannel = null;
        oldPc.close();
      } catch (_) {}
    }
    const rvEl = document.getElementById('remoteVideo');
    if (rvEl) {
      try { rvEl.srcObject = null; } catch (_) {}
      rvEl.classList.add('hidden');
    }
  }

  function handleP2PDataMessage(data) {
    const msgEpoch = streamSessionEpoch;
    if (typeof data === 'string') {
      try {
        const msg = JSON.parse(data);
        if (msg.type === 'cursor_update') applyHostCursor(msg.cursor);
      } catch (_) {}
      return;
    }
    const handleBuf = (buf) => {
      if (msgEpoch !== streamSessionEpoch) return;
      if (!(buf instanceof ArrayBuffer)) return;
      // MKC1 multi-chunk WebRTC frame reassembly header is 16 bytes: struct.Struct(">4sIHHI")
      if (buf.byteLength >= 16) {
        const u8 = new Uint8Array(buf, 0, 4);
        if (u8[0] === 0x4D && u8[1] === 0x4B && u8[2] === 0x43 && u8[3] === 0x31) {
          const dv = new DataView(buf);
          const fid = dv.getUint32(4, false);
          const cidx = dv.getUint16(8, false);
          const totalChunks = dv.getUint16(10, false);
          const totalLen = dv.getUint32(12, false);
          if (totalChunks < 1 || cidx >= totalChunks || totalLen < 1 || totalLen > 32 * 1024 * 1024) return;
          let entry = p2pFragmentMap.get(fid);
          if (!entry) {
            if (p2pFragmentMap.size >= 6) {
              const oldestKey = p2pFragmentMap.keys().next().value;
              p2pFragmentMap.delete(oldestKey);
              sendFastControl({ type: 'frame_ack', dropped: true, need_keyframe: true, ts: Date.now() });
            }
            entry = { totalChunks, totalLen, parts: new Array(totalChunks), received: 0 };
            p2pFragmentMap.set(fid, entry);
          }
          if (!entry.parts[cidx]) {
            entry.parts[cidx] = new Uint8Array(buf, 16);
            entry.received += 1;
          }
          if (entry.received === entry.totalChunks) {
            p2pFragmentMap.delete(fid);
            const assembled = new Uint8Array(entry.totalLen);
            let writeOff = 0;
            for (const part of entry.parts) {
              if (!part) return;
              const copyLen = Math.min(part.byteLength, assembled.byteLength - writeOff);
              assembled.set(part.subarray(0, copyLen), writeOff);
              writeOff += copyLen;
            }
            handleIncomingFrame(assembled.buffer);
          }
          return;
        }
      }
      handleIncomingFrame(buf);
    };

    if (data instanceof ArrayBuffer) {
      handleBuf(data);
    } else if (data instanceof Blob && typeof data.arrayBuffer === 'function') {
      data.arrayBuffer().then(handleBuf).catch(() => {});
    }
  }

  async function handleWebRTCOffer(msg) {
    if (typeof RTCPeerConnection !== 'function' || !msg || !msg.sdp) return;
    const offerEpoch = streamSessionEpoch;
    const offerWs = ws;
    closeWebRTCPeer();
    let pc = null;
    try {
      const iceServers = Array.isArray(msg.iceServers) && msg.iceServers.length > 0
        ? msg.iceServers
        : [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
      pc = new RTCPeerConnection({ iceServers });
      p2pPeerConnection = pc;

      pc.onicecandidate = (ev) => {
        if (pc !== p2pPeerConnection || offerEpoch !== streamSessionEpoch) return;
        if (ev.candidate && ws && ws === offerWs && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'webrtc_ice',
            session_id: mySessionId || 'default',
            candidate: {
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid,
              sdpMLineIndex: ev.candidate.sdpMLineIndex
            }
          }));
        }
      };

      pc.ontrack = (ev) => {
        if (pc !== p2pPeerConnection || offerEpoch !== streamSessionEpoch) return;
        const rvEl = document.getElementById('remoteVideo');
        if (rvEl && ev.streams && ev.streams[0]) {
          rvEl.srcObject = ev.streams[0];
          rvEl.classList.remove('hidden');
          rvEl.play().catch(() => {});
          updateTransportBadge('p2p', 'RTP');
          if (!isAwaitingInitialDisplaySync) {
            isAwaitingSyncedLiveFrame = false;
            clearInitialSyncUnlockTimer();
            if (!remoteOverlaysHiddenAfterFrame) {
              remoteOverlaysHiddenAfterFrame = true;
              syncRemoteStageOverlays();
            }
            markHostSignalAlive(true);
          }
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc !== p2pPeerConnection || offerEpoch !== streamSessionEpoch) return;
        const st = pc.connectionState;
        if (st === 'connected') {
          updateTransportBadge('p2p', activeVideoCodecLabel);
        } else if (st === 'failed' || st === 'closed' || st === 'disconnected') {
          updateTransportBadge('relay', activeVideoCodecLabel);
          if (st === 'failed' || st === 'closed') {
            closeWebRTCPeer();
            if (ws && ws === offerWs && ws.readyState === WebSocket.OPEN) {
              try { ws.send(JSON.stringify({ type: 'request_keyframe', flush: true, ts: Date.now() })); } catch (_) {}
            }
          }
        }
      };

      pc.ondatachannel = (ev) => {
        if (pc !== p2pPeerConnection || offerEpoch !== streamSessionEpoch) return;
        const ch = ev.channel;
        ch.binaryType = 'arraybuffer';
        const onChOpen = () => {
          if (pc !== p2pPeerConnection || offerEpoch !== streamSessionEpoch) return;
          updateTransportBadge('p2p', activeVideoCodecLabel);
        };
        const onChClose = () => {
          if (pc !== p2pPeerConnection || offerEpoch !== streamSessionEpoch) return;
          updateTransportBadge('relay', activeVideoCodecLabel);
        };
        const onChMsg = (e) => {
          if (pc !== p2pPeerConnection || offerEpoch !== streamSessionEpoch) return;
          handleP2PDataMessage(e.data);
        };
        if (ch.label === 'rtc_media') {
          webrtcMediaChannel = ch;
          ch.onopen = onChOpen;
          ch.onclose = onChClose;
          ch.onmessage = onChMsg;
        } else if (ch.label === 'rtc_media_rel') {
          webrtcRelMediaChannel = ch;
          ch.onopen = onChOpen;
          ch.onclose = onChClose;
          ch.onmessage = onChMsg;
        } else if (ch.label === 'rtc_ctrl') {
          webrtcCtrlChannel = ch;
          ch.onopen = onChOpen;
          ch.onclose = onChClose;
          ch.onmessage = onChMsg;
        }
      };

      // Authenticate WebRTC SDP DTLS fingerprint against active E2EE session to defeat Relay SDP-substitution MITM
      if (activeE2eeSession && msg.e2ee_fp_tag) {
        const fpOk = await verifyE2eeSdpFingerprint(msg.sdp, msg.e2ee_fp_tag, 'h2c');
        if (!fpOk) {
          console.error('[SECURITY][E2EE] Rejected WebRTC offer with mismatched DTLS fingerprint (possible MITM)!');
          try { pc.close(); } catch (_) {}
          return;
        }
      }
      await pc.setRemoteDescription({ type: msg.sdpType || 'offer', sdp: msg.sdp });
      if (pc !== p2pPeerConnection || offerEpoch !== streamSessionEpoch) {
        try { pc.close(); } catch (_) {}
        return;
      }
      // Flush any early trickle ICE candidates that arrived while setRemoteDescription was pending
      while (pendingRemoteIceCandidates.length > 0) {
        const queuedCand = pendingRemoteIceCandidates.shift();
        try { await pc.addIceCandidate(queuedCand); } catch (_) {}
      }
      const answer = await pc.createAnswer();
      if (pc !== p2pPeerConnection || offerEpoch !== streamSessionEpoch) {
        try { pc.close(); } catch (_) {}
        return;
      }
      await pc.setLocalDescription(answer);
      if (pc !== p2pPeerConnection || offerEpoch !== streamSessionEpoch) {
        try { pc.close(); } catch (_) {}
        return;
      }
      if (ws && ws === offerWs && ws.readyState === WebSocket.OPEN && pc.localDescription) {
        const ansPayload = {
          type: 'webrtc_answer',
          session_id: mySessionId || 'default',
          sdp: pc.localDescription.sdp,
          sdpType: pc.localDescription.type
        };
        if (activeE2eeSession) {
          const fpTag = await signE2eeSdpFingerprint(pc.localDescription.sdp, 'c2h');
          if (fpTag) ansPayload.e2ee_fp_tag = fpTag;
        }
        ws.send(JSON.stringify(ansPayload));
      }
    } catch (err) {
      console.warn('[MeikovaRelay] WebRTC handshake fallback to WS Relay:', err);
      if (pc && pc === p2pPeerConnection) {
        closeWebRTCPeer();
        updateTransportBadge('relay', activeVideoCodecLabel);
      } else if (pc) {
        try { pc.close(); } catch (_) {}
      }
    }
  }

  async function handleWebRTCIce(msg) {
    if (!p2pPeerConnection || !msg || !msg.candidate) return;
    if (!p2pPeerConnection.remoteDescription) {
      if (pendingRemoteIceCandidates.length < 64) {
        pendingRemoteIceCandidates.push(msg.candidate);
      }
      return;
    }
    try {
      await p2pPeerConnection.addIceCandidate(msg.candidate);
    } catch (_) {}
  }

  function setNetworkSyncOverlay(visible) {
    if (isNetworkSyncOverlayVisible === visible) return;
    isNetworkSyncOverlayVisible = visible;
    const syncEl = document.getElementById('networkSyncOverlay');
    if (syncEl) {
      syncEl.classList.toggle('hidden', !visible);
    }
  }

  function markInteractiveInputSent() {
    lastUserInputTime = performance.now();
    recordUserActivity();
  }

  // Zero-Replay Network Sync Watchdog: detects when user input is genuinely awaiting a delayed WAN frame
  // (lastRealFrameRxTime < lastUserInputTime and waited > stallThreshold), displays a sleek translucent sync
  // indicator, and requests a rate-limited fresh keyframe without amplifying congestion.
  setInterval(() => {
    if (!isConnected || isAutoReconnecting || isAwaitingReconnectLiveFrame || currentView !== 'remote' || !ws || ws.readyState !== WebSocket.OPEN) {
      if (isNetworkSyncOverlayVisible) setNetworkSyncOverlay(false);
      return;
    }
    const now = performance.now();
    const currentRttMs = parseInt(metricPing?.textContent || '40', 10) || 40;
    const awaitingFrameAfterInput = lastUserInputTime > 0 && lastRealFrameRxTime < lastUserInputTime;
    const waitMs = awaitingFrameAfterInput ? (now - lastUserInputTime) : 0;
    const stallThreshold = Math.max(750, Math.min(1800, currentRttMs * 4.0));

    if (awaitingFrameAfterInput && waitMs > stallThreshold && waitMs < 4000) {
      setNetworkSyncOverlay(true);
      if (now - lastKeyframeRequestTime > 1500) {
        lastKeyframeRequestTime = now;
        try {
          ws.send(JSON.stringify({ type: 'request_keyframe', flush: true, ts: Date.now() }));
        } catch (_) {}
      }
    } else if (isNetworkSyncOverlayVisible && (!awaitingFrameAfterInput || now - lastRealFrameRxTime < 250 || waitMs >= 4000)) {
      setNetworkSyncOverlay(false);
    }
  }, 150);

  async function computeFastBlobSig(blob) {
    if (!blob || !blob.size || typeof blob.slice !== 'function') return '';
    try {
      const mid = Math.max(0, (blob.size >> 1) - 16);
      const ab = await blob.slice(mid, mid + 32).arrayBuffer();
      const u8 = new Uint8Array(ab);
      let s = '';
      for (let i = 0; i < u8.length; i += 4) {
        s += u8[i].toString(16) + '-';
      }
      return s;
    } catch (_) {
      return '';
    }
  }

  let lastAcceptedFrameTickTime = 0;
  let scheduledLimitRenderTimer = null;
  let fpsTokenBucket = 30;
  let lastTokenRefillTime = performance.now();

  function consumeFpsLimitToken(now) {
    if (!currentFpsLimit || currentFpsLimit <= 0) return true;
    const maxBurst = Math.max(6, Math.ceil(currentFpsLimit * 0.15));
    const elapsedSec = Math.max(0, (now - lastTokenRefillTime) / 1000.0);
    lastTokenRefillTime = now;
    fpsTokenBucket = Math.min(maxBurst, fpsTokenBucket + elapsedSec * currentFpsLimit * 1.04);
    if (fpsTokenBucket >= 1.0) {
      fpsTokenBucket -= 1.0;
      return true;
    }
    return false;
  }

  let smoothedDisplayFps = 0;

  function recordRenderedFrameTick() {
    frameCount++;
    const now = performance.now();
    const elapsed = (now - lastFpsUpdate) / 1000;
    if (elapsed >= 0.50) {
      let instantFps = Math.max(0, frameCount / elapsed);
      if (currentFpsLimit > 0 && instantFps > currentFpsLimit) {
        instantFps = currentFpsLimit;
      }
      smoothedDisplayFps = smoothedDisplayFps <= 0
        ? instantFps
        : (smoothedDisplayFps * 0.55 + instantFps * 0.45);
      const displayVal = Math.max(0, Math.round(smoothedDisplayFps));
      if (metricFps) {
        metricFps.textContent = displayVal;
      }
      frameCount = 0;
      lastFpsUpdate = now;
    }
  }

  function handleIncomingFrame(data) {
    // Fast-Path for Zero-Knowledge E2EE MKE1 Binary Packets (strict FIFO promise chain preserves MKV1 GOP order!)
    if (data instanceof ArrayBuffer && data.byteLength >= 32) {
      const hdrE = new Uint8Array(data, 0, 4);
      if (hdrE[0] === 0x4D && hdrE[1] === 0x4B && hdrE[2] === 0x45 && hdrE[3] === 0x31) {
        const rxEpoch = streamSessionEpoch;
        e2eeRxChain = e2eeRxChain
          .then(() => (rxEpoch === streamSessionEpoch ? decryptHostBinaryMke1(data) : null))
          .then((plainBuf) => {
            if (plainBuf && rxEpoch === streamSessionEpoch) {
              handleIncomingFrame(plainBuf);
            }
          })
          .catch(() => {});
        return;
      }
    }
    const now = performance.now();
    const frameSize = data instanceof ArrayBuffer ? data.byteLength : (data && data.size ? data.size : 0);

    // Fast-Path for 4-byte MKR0 cached static frame tick: zero network congestion & zero decode CPU!
    if (frameSize === 4) {
      // Never accept or clear reconnect spinner on a 4-byte cached-repeat tick before a fresh full frame arrives!
      if (isAwaitingReconnectLiveFrame) {
        return;
      }
      markHostSignalAlive(false);
      // MKR0 confirms Host captured and verified no pixel delta -> satisfy interactive sync watchdog on static clicks!
      lastRealFrameRxTime = now;
      if (isNetworkSyncOverlayVisible) setNetworkSyncOverlay(false);
      lastAcceptedFrameTickTime = now;
      recordRenderedFrameTick();
      return;
    }

    markHostSignalAlive(false);
    lastRealFrameRxTime = now;
    if (isNetworkSyncOverlayVisible) {
      setNetworkSyncOverlay(false);
    }

    // Fast-Path for MKA1 Binary Opus Audio Stream (32-48 kbps -> WebCodecs AudioDecoder -> AudioWorklet ring buffer)
    if (data instanceof ArrayBuffer && frameSize >= 8) {
      const hdrA = new Uint8Array(data, 0, 4);
      if (hdrA[0] === 0x4D && hdrA[1] === 0x4B && hdrA[2] === 0x41 && hdrA[3] === 0x31) {
        if (typeof handleMKA1OpusPacket === 'function') {
          handleMKA1OpusPacket(data);
        }
        return;
      }
    }

    // Fast-Path for MKV1 Inter-Frame Video Stream (H.264/HEVC/VP8 -> WebCodecs VideoDecoder + VSync)
    if (data instanceof ArrayBuffer && frameSize >= 14) {
      const hdr = new Uint8Array(data, 0, 4);
      if (hdr[0] === 0x4D && hdr[1] === 0x4B && hdr[2] === 0x56 && hdr[3] === 0x31) {
        if (pendingDeltaQueue.length > 0) {
          const droppedDeltas = pendingDeltaQueue.length;
          pendingDeltaQueue.length = 0;
          for (let i = 0; i < droppedDeltas; i++) {
            sendFastControl({ type: 'frame_ack', ts: Date.now() });
          }
        }
        if (pendingFrameBlob !== null) {
          pendingFrameBlob = null;
          sendFastControl({ type: 'frame_ack', dropped: true, ts: Date.now() });
        }
        handleMKV1VideoPacket(data);
        return;
      }
    }

    // Fast-Path for MKD1 Dirty-Tile Delta Packet (4:4:4 crisp text/UI updates)
    if (data instanceof ArrayBuffer && frameSize >= 10) {
      const hdr = new Uint8Array(data, 0, 4);
      if (hdr[0] === 0x4D && hdr[1] === 0x4B && hdr[2] === 0x44 && hdr[3] === 0x31) {
        // Drop pre-keyframe delta patches while awaiting the first live full frame after reconnect
        if (isAwaitingReconnectLiveFrame) {
          sendFastControl({ type: 'frame_ack', dropped: true, need_keyframe: true, ts: Date.now() });
          return;
        }
        if (pendingDeltaQueue.length >= 6) {
          // Extreme client decode stall: flush delta backlog + incoming delta & request 1 clean keyframe
          const dropped = pendingDeltaQueue.length + 1;
          pendingDeltaQueue.length = 0;
          sendFastControl({ type: 'frame_ack', dropped: true, dropped_count: dropped, need_keyframe: true, ts: Date.now() });
          sendFastControl({ type: 'request_keyframe', flush: true, ts: Date.now() });
          return;
        }
        pendingDeltaQueue.push(data);
        if (!isFrameRendering) {
          isFrameRendering = true;
          renderQueuedFrame();
        }
        return;
      }
    }

    // Full JPEG frame supersedes any pending unrendered deltas AND any older pending full frame
    if (pendingDeltaQueue.length > 0) {
      const droppedDeltas = pendingDeltaQueue.length;
      pendingDeltaQueue.length = 0;
      for (let i = 0; i < droppedDeltas; i++) {
        sendFastControl({ type: 'frame_ack', ts: Date.now() });
      }
    }
    if (pendingFrameBlob !== null) {
      sendFastControl({ type: 'frame_ack', dropped: true, ts: Date.now() });
    }
    pendingFrameBlob = data instanceof ArrayBuffer ? new Blob([data], { type: 'image/jpeg' }) : data;

    if (!isFrameRendering) {
      if (hasExplicitFpsOverride && currentFpsLimit > 0 && !consumeFpsLimitToken(performance.now())) {
        if (!scheduledLimitRenderTimer) {
          const delayMs = Math.max(2, Math.floor(1000 / Math.max(1, currentFpsLimit)));
          scheduledLimitRenderTimer = setTimeout(() => {
            scheduledLimitRenderTimer = null;
            if (!isFrameRendering && (pendingFrameBlob || pendingDeltaQueue.length > 0)) {
              isFrameRendering = true;
              renderQueuedFrame();
            }
          }, delayMs);
        }
      } else {
        isFrameRendering = true;
        // Start JPEG decode immediately on background worker thread without artificial setTimeout delay
        renderQueuedFrame();
      }
    }
  }

  function decodeBlob(blob) {
    // 1. Try createImageBitmap without options first (options dictionary breaks WebKit on iOS Safari & PWA)
    if (typeof createImageBitmap === 'function') {
      return createImageBitmap(blob).catch(() => fallbackDecodeImage(blob));
    }
    return fallbackDecodeImage(blob);
  }

  function fallbackDecodeImage(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = (e) => {
        URL.revokeObjectURL(url);
        reject(e);
      };
      img.src = url;
    });
  }

  async function renderDeltaPacket(arrayBuf) {
    const myEpoch = streamSessionEpoch;
    const dv = new DataView(arrayBuf);
    const fullW = dv.getUint16(4, false);
    const fullH = dv.getUint16(6, false);
    const rectCount = dv.getUint16(8, false);
    const rects = [];
    let offset = 10;
    for (let i = 0; i < rectCount; i++) {
      if (offset + 12 > arrayBuf.byteLength) break;
      const rx = dv.getUint16(offset, false);
      const ry = dv.getUint16(offset + 2, false);
      const rw = dv.getUint16(offset + 4, false);
      const rh = dv.getUint16(offset + 6, false);
      const jlen = dv.getUint32(offset + 8, false);
      offset += 12;
      if (offset + jlen > arrayBuf.byteLength) break;
      const blob = new Blob([new Uint8Array(arrayBuf, offset, jlen)], { type: 'image/jpeg' });
      rects.push({ x: rx, y: ry, w: rw, h: rh, blob });
      offset += jlen;
    }
    if (rects.length === 0) {
      sendFastControl({ type: 'frame_ack', ts: Date.now() });
      return;
    }

    const decoded = await Promise.all(rects.map(r => decodeBlob(r.blob)));
    if (myEpoch !== streamSessionEpoch) {
      decoded.forEach(closeSurfaceObject);
      return;
    }
    pendingVSyncDeltas.push({ fullW, fullH, rects, decoded });
    scheduleVSyncPaint(true);
  }

  async function renderQueuedFrame() {
    const myEpoch = streamSessionEpoch;
    if (!pendingFrameBlob && pendingDeltaQueue.length === 0) {
      isFrameRendering = false;
      return;
    }

    if (!pendingFrameBlob && pendingDeltaQueue.length > 0) {
      const deltaBuf = pendingDeltaQueue.shift();
      try {
        await renderDeltaPacket(deltaBuf);
      } catch (err) {
        console.warn('[MeikovaRelay] Delta render fallback error:', err);
        if (myEpoch === streamSessionEpoch) {
          sendFastControl({ type: 'frame_ack', ts: Date.now() });
        }
      }
      // NEVER clobber isFrameRendering when an obsolete epoch resolves after flushClientMediaPipeline!
      if (myEpoch !== streamSessionEpoch) {
        return;
      }
      if (pendingFrameBlob || pendingDeltaQueue.length > 0) {
        renderQueuedFrame();
      } else {
        isFrameRendering = false;
      }
      return;
    }

    const blobToRender = pendingFrameBlob;
    pendingFrameBlob = null;

    try {
      const imgObj = await decodeBlob(blobToRender);
      if (myEpoch !== streamSessionEpoch) {
        closeSurfaceObject(imgObj);
        return;
      }
      lastDecodedBlobSize = blobToRender.size;
      enqueueReadyFullSurface(imgObj, true);
    } catch (err) {
      console.warn('[MeikovaRelay] Frame render fallback error:', err);
      if (myEpoch === streamSessionEpoch) {
        sendFastControl({ type: 'frame_ack', ts: Date.now() });
      }
    }

    if (myEpoch !== streamSessionEpoch) {
      return;
    }
    if (pendingFrameBlob || pendingDeltaQueue.length > 0) {
      renderQueuedFrame();
    } else {
      isFrameRendering = false;
    }
  }

  // --- MULTI-MONITOR SELECTION & INTERACTIVE GRID ---
  function updateMonitorMenuUI(activeId = 0) {
    const idNum = parseInt(activeId, 10) || 0;
    if (monitorSelector) monitorSelector.value = String(idNum);

    if (monitorCurrentLabel) {
      if (idNum === 0) {
        monitorCurrentLabel.setAttribute('data-i18n', 'deck.monitor_all');
        monitorCurrentLabel.textContent = (typeof t === 'function' && t('deck.monitor_all')) ? t('deck.monitor_all') : 'Tất cả';
      } else {
        const mon = hostMonitors.find(m => m.id === idNum);
        if (mon && mon.id === 1 && (!mon.name || mon.name === 'Màn hình chính' || mon.name === 'Primary Display')) {
          monitorCurrentLabel.setAttribute('data-i18n', 'deck.monitor_primary_short');
          monitorCurrentLabel.textContent = (typeof t === 'function' && t('deck.monitor_primary_short')) ? t('deck.monitor_primary_short') : (typeof t === 'function' && t('deck.monitor_primary')) ? t('deck.monitor_primary') : 'Màn chính';
        } else {
          monitorCurrentLabel.removeAttribute('data-i18n');
          monitorCurrentLabel.textContent = (typeof t === 'function' && t('deck.monitor_single_short', { num: idNum })) ? t('deck.monitor_single_short', { num: idNum }) : `Màn ${idNum}`;
        }
      }
    }

    if (monitorMenuList) {
      monitorMenuList.querySelectorAll('.quality-menu-item').forEach(item => {
        const itemMonId = parseInt(item.dataset.monId, 10);
        const isActive = itemMonId === idNum;
        item.classList.toggle('active', isActive);
        const check = item.querySelector('.quality-check');
        if (check) check.classList.toggle('hidden', !isActive);
      });
    }
  }

  function populateMonitors(monitors, activeId = 0) {
    if (!monitors || monitors.length === 0) return;
    hostMonitors = monitors;
    const currentActiveId = parseInt(activeId, 10) || 0;
    if (monitorSelector) monitorSelector.value = String(currentActiveId);

    const countStr = monitors.length > 1 ? ` (${monitors.length})` : '';
    const allTitle = (typeof t === 'function' && t('deck.monitor_all_title'))
      ? t('deck.monitor_all_title', { count: monitors.length })
      : `Tất cả màn hình${countStr}`;
    const allDesc = (typeof t === 'function' && t('deck.monitor_all_desc'))
      ? t('deck.monitor_all_desc')
      : 'Truyền phát toàn bộ không gian làm việc đa màn hình';

    let html = `
      <button type="button" class="quality-menu-item ${currentActiveId === 0 ? 'active' : ''}" data-mon-id="0">
        <span class="quality-item-badge">ALL</span>
        <div class="quality-item-text">
          <div class="quality-item-title">${escapeHtml(allTitle)}</div>
          <div class="quality-item-desc">${escapeHtml(allDesc)}</div>
        </div>
        <span class="quality-check ${currentActiveId === 0 ? '' : 'hidden'}">
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
        </span>
      </button>
    `;

    monitors.forEach(m => {
      const isAct = (m.id === currentActiveId);
      let monName = m.name;
      if (m.id === 1 && (!m.name || m.name === 'Màn hình chính' || m.name === 'Primary Display')) {
        monName = (typeof t === 'function' && t('deck.monitor_primary')) ? t('deck.monitor_primary') : (m.name || 'Màn hình chính');
      } else if (!m.name || m.name.startsWith('Màn hình') || m.name.startsWith('Display') || m.name.startsWith('Màn ')) {
        monName = (typeof t === 'function' && t('deck.monitor_single', { num: m.id })) ? t('deck.monitor_single', { num: m.id }) : `Màn hình #${m.id}`;
      }
      const monDesc = `${m.width} x ${m.height} // ${monName}`;
      html += `
        <button type="button" class="quality-menu-item ${isAct ? 'active' : ''}" data-mon-id="${m.id}">
          <span class="quality-item-badge">M${m.id}</span>
          <div class="quality-item-text">
            <div class="quality-item-title">${escapeHtml(monName)}</div>
            <div class="quality-item-desc">${escapeHtml(monDesc)}</div>
          </div>
          <span class="quality-check ${isAct ? '' : 'hidden'}">
            <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>
          </span>
        </button>
      `;
    });

    if (monitorMenuList) {
      monitorMenuList.innerHTML = html;
      monitorMenuList.querySelectorAll('.quality-menu-item').forEach(btn => {
        btn.addEventListener('click', () => {
          const monId = parseInt(btn.dataset.monId, 10);
          updateMonitorMenuUI(monId);
          monitorMenuDropdown?.classList.add('hidden');
          btnMonitorMenu?.classList.remove('btn-active');

          if (!isConnected || !ws) return;
          if (monId !== 0 && isGridMode) {
            setGridMode(false);
          }
          ws.send(JSON.stringify({
            type: 'switch_monitor',
            monitor_id: monId
          }));
          saveActivePairSettingsPatch({ monitorId: monId });
        });
      });
    }

    updateMonitorMenuUI(currentActiveId);

    // Show/hide Grid button on floating deck
    if (monitors.length > 1) {
      btnToggleGrid?.classList.remove('hidden');
      initMonitorGrid();
    } else {
      btnToggleGrid?.classList.add('hidden');
      gridControls?.classList.add('hidden');
      setGridMode(false);
    }
  }

  function initMonitorGrid() {
    if (!monitorGrid || hostMonitors.length < 2) return;
    
    // Load saved order or default to monitors' IDs
    const savedOrder = localStorage.getItem('meikova_grid_order');
    let order = [];
    if (savedOrder) {
      try {
        order = JSON.parse(savedOrder);
      } catch {}
    }
    const currentIds = hostMonitors.map(m => m.id);
    if (!Array.isArray(order) || order.length !== currentIds.length || !order.every(id => currentIds.includes(id))) {
      order = [...currentIds];
    }
    gridMonitorOrder = order;

    renderGridTiles();
  }

  function renderGridTiles() {
    if (!monitorGrid) return;
    monitorGrid.innerHTML = '';
    monitorTileMap.clear();

    gridMonitorOrder.forEach(monId => {
      const mon = hostMonitors.find(m => m.id === monId);
      if (!mon) return;

      const tile = document.createElement('div');
      tile.className = 'monitor-tile';
      tile.draggable = true;
      tile.dataset.monId = String(mon.id);

      tile.innerHTML = `
        <div class="tile-header">
          <div class="tile-grip-wrap">
            <span class="tile-grip" title="Kéo thả để sắp xếp">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="6" r="1.5" fill="currentColor"/><circle cx="15" cy="6" r="1.5" fill="currentColor"/><circle cx="9" cy="12" r="1.5" fill="currentColor"/><circle cx="15" cy="12" r="1.5" fill="currentColor"/><circle cx="9" cy="18" r="1.5" fill="currentColor"/><circle cx="15" cy="18" r="1.5" fill="currentColor"/></svg>
            </span>
            <span class="tile-title">${escapeHtml(mon.name)}</span>
            <span class="tile-res-badge">${mon.width}x${mon.height}</span>
          </div>
          <div class="tile-actions">
            <button type="button" class="tile-btn-action btn-tile-focus" title="Xem riêng màn này">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>
            </button>
          </div>
        </div>
        <div class="tile-canvas-wrap">
          <canvas class="monitor-canvas" width="${mon.width}" height="${mon.height}" tabindex="0"></canvas>
        </div>
      `;

      const canvas = tile.querySelector('canvas');
      const tileCtx = canvas.getContext('2d');
      monitorTileMap.set(mon.id, { tile, canvas, ctx: tileCtx, mon });

      // Focus button: switch to single monitor view
      tile.querySelector('.btn-tile-focus').addEventListener('click', (e) => {
        e.stopPropagation();
        setGridMode(false);
        updateMonitorMenuUI(mon.id);
        ws.send(JSON.stringify({ type: 'switch_monitor', monitor_id: mon.id }));
        saveActivePairSettingsPatch({ monitorId: mon.id });
      });

      // Mouse & touch events forwarding for this monitor
      setupTileCanvasInput(canvas, mon);

      // HTML5 Drag and Drop handlers
      setupTileDragAndDrop(tile);

      monitorGrid.appendChild(tile);
    });

    applyGridLayoutClass();
  }

  function applyGridLayoutClass() {
    if (!monitorGrid) return;
    monitorGrid.classList.remove('layout-side-by-side', 'layout-stacked');
    if (gridLayoutMode === 'stacked') {
      monitorGrid.classList.add('layout-stacked');
    } else {
      monitorGrid.classList.add('layout-side-by-side');
    }
  }

  let draggedTile = null;

  function setupTileDragAndDrop(tile) {
    tile.addEventListener('dragstart', (e) => {
      draggedTile = tile;
      tile.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', tile.dataset.monId);
    });

    tile.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (draggedTile && draggedTile !== tile) {
        tile.classList.add('drag-over');
      }
    });

    tile.addEventListener('dragleave', () => {
      tile.classList.remove('drag-over');
    });

    tile.addEventListener('drop', (e) => {
      e.preventDefault();
      tile.classList.remove('drag-over');
      if (!draggedTile || draggedTile === tile) return;

      const fromId = parseInt(draggedTile.dataset.monId, 10);
      const toId = parseInt(tile.dataset.monId, 10);

      const fromIdx = gridMonitorOrder.indexOf(fromId);
      const toIdx = gridMonitorOrder.indexOf(toId);

      if (fromIdx !== -1 && toIdx !== -1) {
        gridMonitorOrder.splice(fromIdx, 1);
        gridMonitorOrder.splice(toIdx, 0, fromId);
        localStorage.setItem('meikova_grid_order', JSON.stringify(gridMonitorOrder));
        renderGridTiles();
      }
    });

    tile.addEventListener('dragend', () => {
      tile.classList.remove('dragging');
      document.querySelectorAll('.monitor-tile').forEach(t => t.classList.remove('drag-over'));
      draggedTile = null;
    });
  }

  function setupTileCanvasInput(canvas, mon) {
    function getTileCoords(e) {
      const rect = canvas.getBoundingClientRect();
      const normX = Math.max(0.0, Math.min(1.0, (e.clientX - rect.left) / rect.width));
      const normY = Math.max(0.0, Math.min(1.0, (e.clientY - rect.top) / rect.height));
      return { x: normX, y: normY };
    }

    let lastTileMove = 0;
    canvas.addEventListener('mousemove', (e) => {
      if (!isConnected) return;
      const now = performance.now();
      if (now - lastTileMove < 25) return;
      lastTileMove = now;
      const c = getTileCoords(e);
      ws.send(JSON.stringify({
        type: 'mouse_move',
        x: c.x,
        y: c.y,
        monitor_id: mon.id
      }));
    });

    canvas.addEventListener('mousedown', (e) => {
      if (!isConnected) return;
      canvas.focus();
      const c = getTileCoords(e);
      ws.send(JSON.stringify({
        type: 'mouse_down',
        button: e.button,
        x: c.x,
        y: c.y,
        monitor_id: mon.id
      }));
    });

    canvas.addEventListener('mouseup', (e) => {
      if (!isConnected) return;
      const c = getTileCoords(e);
      ws.send(JSON.stringify({
        type: 'mouse_up',
        button: e.button,
        x: c.x,
        y: c.y,
        monitor_id: mon.id
      }));
    });

    canvas.addEventListener('contextmenu', e => e.preventDefault());

    canvas.addEventListener('wheel', (e) => {
      if (!isConnected) return;
      e.preventDefault();
      const c = getTileCoords(e);
      ws.send(JSON.stringify({
        type: 'mouse_wheel',
        delta_y: e.deltaY,
        x: c.x,
        y: c.y,
        monitor_id: mon.id
      }));
    }, { passive: false });
  }

  function setGridMode(enable) {
    isGridMode = enable;
    if (isGridMode) {
      viewportBox?.classList.add('hidden');
      monitorGrid?.classList.remove('hidden');
      gridControls?.classList.remove('hidden');
      btnToggleGrid?.classList.add('active');
      renderGridTiles();
      // Ensure host streams all monitors so sub-rectangles can be extracted
      if (monitorSelector && monitorSelector.value !== "0") {
        updateMonitorMenuUI(0);
        ws.send(JSON.stringify({ type: 'switch_monitor', monitor_id: 0 }));
      }
    } else {
      monitorGrid?.classList.add('hidden');
      viewportBox?.classList.remove('hidden');
      gridControls?.classList.add('hidden');
      btnToggleGrid?.classList.remove('active');
    }
  }

  btnToggleGrid?.addEventListener('click', () => {
    setGridMode(!isGridMode);
  });

  btnGridSideBySide?.addEventListener('click', () => {
    gridLayoutMode = 'side-by-side';
    btnGridSideBySide.classList.add('active');
    btnGridStacked?.classList.remove('active');
    applyGridLayoutClass();
  });

  btnGridInvert?.addEventListener('click', () => {
    gridMonitorOrder.reverse();
    localStorage.setItem('meikova_grid_order', JSON.stringify(gridMonitorOrder));
    renderGridTiles();
  });

  btnGridStacked?.addEventListener('click', () => {
    gridLayoutMode = 'stacked';
    btnGridStacked.classList.add('active');
    btnGridSideBySide?.classList.remove('active');
    applyGridLayoutClass();
  });

  monitorSelector.addEventListener('change', () => {
    if (!isConnected) return;
    const monId = parseInt(monitorSelector.value, 10);
    if (monId !== 0 && isGridMode) {
      setGridMode(false);
    }
    ws.send(JSON.stringify({
      type: 'switch_monitor',
      monitor_id: monId
    }));
    saveActivePairSettingsPatch({ monitorId: monId });
  });

  let currentFpsLimit = Math.max(0, Math.min(1000, parseInt(localStorage.getItem('meikova_fps_limit') || '0', 10) || 0));
  let currentEncoderMode = 'auto';
  let isStaticCacheEnabled = true;

  const QUALITY_SHORT_LABELS = {
    'auto_sync': 'SYNC',
    'native_1to1': '1:1',
    'crisp_2k_4k': 'ULTRA',
    'crisp_hd': 'HIGH',
    'balanced': 'STD',
    'speed_60': 'FAST',
    'grayscale': 'MONO',
    'eco': 'ECO',
    'ultra_120': '120',
    'extreme_144': '144',
    'native_120_1to1': '1:1',
    'wan_60_turbo': 'WAN60'
  };

  function updateQualityMenuUI(preset) {
    if (qualityCurrentLabel) {
      const baseLbl = QUALITY_SHORT_LABELS[preset] || preset.toUpperCase();
      const fpsLbl = currentFpsLimit > 0 ? `${currentFpsLimit}FPS` : 'AUTO';
      qualityCurrentLabel.textContent = preset === 'auto_sync' ? (currentFpsLimit > 0 ? `SYNC · ${fpsLbl}` : 'AUTO SYNC') : `${baseLbl} · ${fpsLbl}`;
    }
    document.querySelectorAll('#qualityMenuDropdown .quality-menu-item').forEach(item => {
      const isThis = item.getAttribute('data-preset') === preset;
      item.classList.toggle('active', isThis);
      const check = item.querySelector('.quality-check');
      if (check) check.classList.toggle('hidden', !isThis);
    });
  }

  const DECK_DROPDOWNS = [
    { getDropdown: () => monitorMenuDropdown, getBtn: () => btnMonitorMenu },
    { getDropdown: () => resolutionMenuDropdown, getBtn: () => btnResolutionMenu },
    { getDropdown: () => qualityMenuDropdown, getBtn: () => btnQualityMenu },
    { getDropdown: () => protocolMenuDropdown, getBtn: () => btnProtocolMenu },
    { getDropdown: () => shortcutsMenuDropdown, getBtn: () => btnShortcutsMenu },
    { getDropdown: () => moreToolsMenuDropdown, getBtn: () => btnMoreToolsMenu, onInactive: () => updateToolsMenuState?.() },
    { getDropdown: () => snippetsMenuDropdown, getBtn: () => btnSnippetsMenu },
    { getDropdown: () => keyboardMenuDropdown, getBtn: () => btnMobileKeyboard, onInactive: () => updateKeyboardMenuUI?.() },
    { getDropdown: () => powerMenuDropdown, getBtn: () => btnPowerMenu },
    { getDropdown: () => deckModeDropdown, getBtn: () => btnDeckDisplayMode },
  ];

  function closeAllDeckDropdowns(exceptDropdown = null) {
    for (const item of DECK_DROPDOWNS) {
      const d = item.getDropdown();
      const b = item.getBtn();
      if (d && d !== exceptDropdown) {
        d.classList.add('hidden');
        if (item.onInactive) {
          item.onInactive();
        } else if (b) {
          b.classList.remove('btn-active');
        }
      }
    }
  }

  // Helper to dynamically position deck popovers directly aligned with their trigger button
  function positionDeckDropdown(triggerBtn, dropdownEl) {
    if (!triggerBtn || !dropdownEl) return;
    const isDeckAtTop = (remoteSection && remoteSection.classList.contains('deck-at-top')) ||
                         document.body.classList.contains('deck-at-top') ||
                         (floatingDeck && (floatingDeck.classList.contains('deck--top-pinned') || floatingDeck.classList.contains('deck--top-unpinned')));
    const isMobile = window.innerWidth <= 767 || window.innerHeight <= 560;
    const btnRect = triggerBtn.getBoundingClientRect();
    const stageEl = dropdownEl.offsetParent || remoteSection || document.body;
    const stageRect = stageEl.getBoundingClientRect();
    const bottomNavReserve = (!document.body.classList.contains('remote-active') && window.innerWidth <= 767) ? 68 : 18;

    // Calculate offset relative to dropdownEl's containing block (#remoteSection starts below .topbar)
    let maxAvailHeight = 380;
    if (isDeckAtTop) {
      const relTop = Math.max(6, Math.round(btnRect.bottom - stageRect.top + 6));
      dropdownEl.style.top = `${relTop}px`;
      dropdownEl.style.bottom = 'auto';
      maxAvailHeight = Math.max(130, Math.floor(window.innerHeight - btnRect.bottom - bottomNavReserve));
    } else {
      const relBottom = Math.max(8, Math.round(stageRect.bottom - btnRect.top + 6));
      dropdownEl.style.bottom = `${relBottom}px`;
      dropdownEl.style.top = 'auto';
      maxAvailHeight = Math.max(130, Math.floor(btnRect.top - stageRect.top - 12));
    }
    dropdownEl.style.maxHeight = `${maxAvailHeight}px`;

    // Horizontal placement
    if (isMobile) {
      dropdownEl.style.left = '50%';
      dropdownEl.style.right = 'auto';
      dropdownEl.style.transform = 'translateX(-50%)';
      dropdownEl.style.width = 'min(calc(100vw - 16px), 420px)';
      dropdownEl.style.maxWidth = 'min(calc(100vw - 16px), 420px)';
      return;
    }

    const wasHidden = dropdownEl.classList.contains('hidden');
    if (wasHidden) {
      dropdownEl.style.visibility = 'hidden';
      dropdownEl.classList.remove('hidden');
    }
    const menuWidth = dropdownEl.offsetWidth || 340;
    if (wasHidden) {
      dropdownEl.classList.add('hidden');
      dropdownEl.style.visibility = '';
    }

    const stageWidth = stageRect.width || window.innerWidth;
    let left = (btnRect.left - stageRect.left) + (btnRect.width / 2) - (menuWidth / 2);
    const maxLeft = stageWidth - menuWidth - 12;
    left = Math.max(12, Math.min(left, maxLeft));

    dropdownEl.style.left = `${Math.round(left)}px`;
    dropdownEl.style.right = 'auto';
    dropdownEl.style.transform = 'none';
    dropdownEl.style.width = '';
    dropdownEl.style.maxWidth = 'min(94vw, 480px)';
  }

  // Desktop Wheel & Drag-to-Scroll on Floating Deck
  if (floatingDeck) {
    floatingDeck.addEventListener('wheel', (e) => {
      if (floatingDeck.scrollWidth > floatingDeck.clientWidth) {
        if (Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
          e.preventDefault();
          floatingDeck.scrollLeft += e.deltaY;
        }
      }
    }, { passive: false });

    const repositionOpenDeckDropdowns = () => {
      for (const item of DECK_DROPDOWNS) {
        const d = item.getDropdown();
        const b = item.getBtn();
        if (d && !d.classList.contains('hidden') && b) {
          positionDeckDropdown(b, d);
        }
      }
    };
    floatingDeck.addEventListener('scroll', repositionOpenDeckDropdowns, { passive: true });
    window.addEventListener('resize', repositionOpenDeckDropdowns, { passive: true });
    window.addEventListener('orientationchange', () => setTimeout(repositionOpenDeckDropdowns, 80), { passive: true });

    let isDeckDragging = false;
    let deckStartX = 0;
    let deckScrollLeft = 0;

    floatingDeck.addEventListener('mousedown', (e) => {
      if (e.target.closest('button, select, input, a, .quality-menu')) return;
      isDeckDragging = true;
      deckStartX = e.pageX - floatingDeck.offsetLeft;
      deckScrollLeft = floatingDeck.scrollLeft;
      floatingDeck.style.cursor = 'grabbing';
      floatingDeck.style.userSelect = 'none';
    });

    window.addEventListener('mousemove', (e) => {
      if (!isDeckDragging) return;
      e.preventDefault();
      const x = e.pageX - floatingDeck.offsetLeft;
      const walk = (x - deckStartX) * 1.5;
      floatingDeck.scrollLeft = deckScrollLeft - walk;
    });

    window.addEventListener('mouseup', () => {
      if (isDeckDragging) {
        isDeckDragging = false;
        floatingDeck.style.cursor = '';
        floatingDeck.style.removeProperty('user-select');
      }
    });
  }

  function handleViewportResize() {
    syncTrueViewportHeight();
    if (currentView === 'remote') {
      fitCanvasToViewport();
    }
    const isMobileDevice = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
                           (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) ||
                           window.innerWidth <= 1024;
    if (isMobileDevice && isConnected && currentView === 'remote') {
      panX = 0;
      panY = 0;
      applyCanvasTransform();
    }
    for (const item of DECK_DROPDOWNS) {
      const d = item.getDropdown();
      const b = item.getBtn();
      if (d && !d.classList.contains('hidden') && b) {
        positionDeckDropdown(b, d);
      }
    }
    if (typeof placeAllIndicators === 'function') placeAllIndicators();
  }

  window.addEventListener('resize', handleViewportResize);
  window.addEventListener('orientationchange', () => {
    setTimeout(handleViewportResize, 150);
  });

  // Toggle Quality Popover Menu
  if (btnQualityMenu) {
    btnQualityMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      if (qualityMenuDropdown) {
        const isOpening = qualityMenuDropdown.classList.contains('hidden');
        closeAllDeckDropdowns(isOpening ? qualityMenuDropdown : null);
        qualityMenuDropdown.classList.toggle('hidden', !isOpening);
        btnQualityMenu.classList.toggle('btn-active', isOpening);
        if (isOpening) {
          positionDeckDropdown(btnQualityMenu, qualityMenuDropdown);
        }
      }
    });
  }

  let currentStreamMode = localStorage.getItem('meikova_stream_mode') || 'adaptive_vfr';
  if (currentStreamMode === 'adaptive_hybrid') currentStreamMode = 'adaptive_vfr';
  if (currentStreamMode === 'youtube_smooth') currentStreamMode = 'continuous_cfr';
  if (currentStreamMode === 'zero_replay') currentStreamMode = 'low_latency_drop';

  function updateStreamModeUI(mode) {
    if (!['adaptive_vfr', 'continuous_cfr', 'low_latency_drop', 'adaptive_hybrid', 'youtube_smooth', 'zero_replay'].includes(mode)) {
      mode = 'adaptive_vfr';
    }
    const _smAliases = { 'adaptive_hybrid': 'adaptive_vfr', 'youtube_smooth': 'continuous_cfr', 'zero_replay': 'low_latency_drop' };
    mode = _smAliases[mode] || mode;
    currentStreamMode = mode;
    localStorage.setItem('meikova_stream_mode', mode);
    const badge = document.getElementById('streamModeCurrentBadge');
    if (badge) {
      const keyMap = {
        adaptive_vfr: 'deck.stream_mode_vfr',
        continuous_cfr: 'deck.stream_mode_cfr',
        low_latency_drop: 'deck.stream_mode_drop',
        adaptive_hybrid: 'deck.stream_mode_vfr',
        youtube_smooth: 'deck.stream_mode_cfr',
        zero_replay: 'deck.stream_mode_drop'
      };
      const i18nKey = keyMap[mode] || 'deck.stream_mode_vfr';
      badge.setAttribute('data-i18n', i18nKey);
      badge.textContent = (typeof t === 'function' && t(i18nKey)) ? t(i18nKey).toUpperCase() : 'ADAPTIVE VFR';
    }
    document.querySelectorAll('#streamModePills .stream-mode-pill').forEach(pill => {
      pill.classList.toggle('active', pill.getAttribute('data-stream-mode') === mode);
    });
    const selHostMode = document.getElementById('selHostStreamMode');
    if (selHostMode) selHostMode.value = mode;
  }

  document.querySelectorAll('#streamModePills .stream-mode-pill').forEach(pill => {
    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      const mode = pill.getAttribute('data-stream-mode') || 'adaptive_vfr';
      updateStreamModeUI(mode);
      lastAcceptedFrameTickTime = 0;
      fpsTokenBucket = Math.max(6, Math.ceil((currentFpsLimit || 60) * 0.15));
      lastTokenRefillTime = performance.now();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'set_stream_mode',
          stream_mode: mode,
          fps_limit: currentFpsLimit > 0 ? currentFpsLimit : 0,
          uncapped: currentFpsLimit <= 0
        }));
      }
      saveActivePairSettingsPatch({ streamMode: mode });
      const modeNameMap = {
        adaptive_vfr: 'Adaptive VFR',
        continuous_cfr: 'Continuous CFR',
        low_latency_drop: 'Zero-Queue Drop',
        adaptive_hybrid: 'Adaptive VFR',
        youtube_smooth: 'Continuous CFR',
        zero_replay: 'Zero-Queue Drop'
      };
      showToast(t('toast.stream_mode_applied', { mode: modeNameMap[mode] || mode }), 'success');
    });
  });

  // --- SMART VISUAL FILTER & SHARPENING MODE (Normal, Crisp Text, Night Shield, High Contrast) ---
  const urlInitParams = new URLSearchParams(window.location.search);
  let currentColorFilter = urlInitParams.get('colorFilter') || urlInitParams.get('color_filter') || localStorage.getItem('meikova_color_filter') || 'normal';
  let isAutoLockDisconnectEnabled = urlInitParams.get('autoLockDisconnect') === '1' || localStorage.getItem('meikova_auto_lock_disconnect') === '1';
  let isIdleFpsSaverEnabled = urlInitParams.get('idleFpsSaver') === '1' || localStorage.getItem('meikova_idle_fps_saver') === '1';

  function updateColorFilterUI(filterMode) {
    if (!['normal', 'crisp_text', 'night_shield', 'high_contrast'].includes(filterMode)) {
      filterMode = 'normal';
    }
    currentColorFilter = filterMode;
    try { localStorage.setItem('meikova_color_filter', filterMode); } catch (_) {}
    const targets = [remoteCanvas, document.getElementById('remoteVideo'), ...document.querySelectorAll('.monitor-tile canvas')].filter(Boolean);
    targets.forEach(c => {
      c.classList.remove('visual-filter--crisp_text', 'visual-filter--night_shield', 'visual-filter--high_contrast');
      if (filterMode !== 'normal') {
        c.classList.add(`visual-filter--${filterMode}`);
      }
    });
    const badge = document.getElementById('colorFilterCurrentBadge');
    if (badge) {
      const keyMap = {
        normal: 'deck.color_filter_normal',
        crisp_text: 'deck.color_filter_crisp',
        night_shield: 'deck.color_filter_night',
        high_contrast: 'deck.color_filter_contrast'
      };
      const i18nKey = keyMap[filterMode] || 'deck.color_filter_normal';
      badge.setAttribute('data-i18n', i18nKey);
      badge.textContent = (typeof t === 'function' && t(i18nKey)) ? t(i18nKey).toUpperCase() : (filterMode || 'STANDARD').toUpperCase();
    }
    document.querySelectorAll('#colorFilterPills .color-filter-pill').forEach(pill => {
      pill.classList.toggle('active', pill.getAttribute('data-color-filter') === filterMode);
    });
    const selCf = document.getElementById('selHostColorFilter');
    if (selCf) selCf.value = filterMode;
  }

  updateColorFilterUI(currentColorFilter);

  document.querySelectorAll('#colorFilterPills .color-filter-pill').forEach(pill => {
    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      const cf = pill.getAttribute('data-color-filter') || 'normal';
      updateColorFilterUI(cf);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'set_color_filter', color_filter: cf }));
      }
      saveActivePairSettingsPatch({ colorFilter: cf });
      showToast(t('toast.color_filter_applied', { filter: pill.textContent.trim() || cf }), 'info');
    });
  });

  // --- FLOATING PICTURE-IN-PICTURE (PiP) MINI-MONITOR ---
  let pipVideoEl = null;
  document.getElementById('btnDropdownPip')?.addEventListener('click', async () => {
    moreToolsMenuDropdown?.classList.add('hidden');
    btnMoreToolsMenu?.classList.remove('btn-active');
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        document.getElementById('badgePipActive')?.classList.add('hidden');
        showToast(t('toast.pip_disabled'), 'info');
        return;
      }
      const liveVideoEl = document.getElementById('remoteVideo');
      const isWebRtcVideoActive = Boolean(liveVideoEl && !liveVideoEl.classList.contains('hidden') && liveVideoEl.srcObject);
      if (isWebRtcVideoActive && typeof liveVideoEl.requestPictureInPicture === 'function' && document.pictureInPictureEnabled) {
        liveVideoEl.addEventListener('leavepictureinpicture', () => {
          document.getElementById('badgePipActive')?.classList.add('hidden');
        }, { once: true });
        await liveVideoEl.requestPictureInPicture();
        document.getElementById('badgePipActive')?.classList.remove('hidden');
        showToast(t('toast.pip_enabled'), 'success');
        return;
      }
      if (!remoteCanvas || typeof remoteCanvas.captureStream !== 'function' || !document.pictureInPictureEnabled) {
        showToast(t('toast.pip_unsupported'), 'warning');
        return;
      }
      if (!pipVideoEl) {
        pipVideoEl = document.createElement('video');
        pipVideoEl.muted = true;
        pipVideoEl.playsInline = true;
        pipVideoEl.style.position = 'fixed';
        pipVideoEl.style.width = '1px';
        pipVideoEl.style.height = '1px';
        pipVideoEl.style.opacity = '0';
        pipVideoEl.style.pointerEvents = 'none';
        document.body.appendChild(pipVideoEl);
        pipVideoEl.addEventListener('leavepictureinpicture', () => {
          document.getElementById('badgePipActive')?.classList.add('hidden');
        });
      }
      pipVideoEl.srcObject = remoteCanvas.captureStream(60);
      await pipVideoEl.play();
      await pipVideoEl.requestPictureInPicture();
      document.getElementById('badgePipActive')?.classList.remove('hidden');
      showToast(t('toast.pip_enabled'), 'success');
    } catch (err) {
      console.warn('[MeikovaRelay] PiP error:', err);
      showToast(t('toast.pip_unsupported'), 'warning');
    }
  });

  // --- QUICK-LAUNCH URL ON REMOTE HOST ---
  document.getElementById('btnDropdownOpenUrl')?.addEventListener('click', async () => {
    moreToolsMenuDropdown?.classList.add('hidden');
    btnMoreToolsMenu?.classList.remove('btn-active');
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    const rawUrl = await showPromptModal({
      title: t('deck.tool_open_url'),
      message: t('toast.open_url_prompt'),
      defaultValue: 'https://',
      placeholder: 'https://example.com'
    });
    if (rawUrl && rawUrl.trim() && rawUrl.trim() !== 'https://') {
      ws.send(JSON.stringify({ type: 'open_remote_url', url: rawUrl.trim() }));
    }
  });

  // --- AUTO-LOCK WORKSTATION ON DISCONNECT ---
  document.getElementById('btnDropdownAutoLock')?.addEventListener('click', () => {
    moreToolsMenuDropdown?.classList.add('hidden');
    btnMoreToolsMenu?.classList.remove('btn-active');
    isAutoLockDisconnectEnabled = !isAutoLockDisconnectEnabled;
    try { localStorage.setItem('meikova_auto_lock_disconnect', isAutoLockDisconnectEnabled ? '1' : '0'); } catch (_) {}
    document.getElementById('badgeAutoLockActive')?.classList.toggle('hidden', !isAutoLockDisconnectEnabled);
    const chkAl = document.getElementById('chkHostAutoLock');
    if (chkAl) chkAl.checked = isAutoLockDisconnectEnabled;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'set_auto_lock_disconnect', enabled: isAutoLockDisconnectEnabled }));
    }
    saveActivePairSettingsPatch({ autoLockOnDisconnect: isAutoLockDisconnectEnabled });
    showToast(isAutoLockDisconnectEnabled ? t('toast.auto_lock_enabled') : t('toast.auto_lock_disabled'), 'info');
  });

  function syncFpsLimitUI(limitVal) {
    const parsed = parseInt(limitVal, 10);
    currentFpsLimit = (!isNaN(parsed) && parsed > 0) ? Math.min(1000, Math.max(1, parsed)) : 0;
    try {
      localStorage.setItem('meikova_fps_limit', String(currentFpsLimit));
    } catch (_) {}
    const isUncapped = currentFpsLimit <= 0;
    const badge = document.getElementById('fpsLimitCurrentBadge');
    if (badge) {
      if (isUncapped) {
        badge.setAttribute('data-i18n', 'deck.fps_badge_uncapped');
        badge.removeAttribute('data-i18n-params');
        badge.textContent = (typeof t === 'function' && t('deck.fps_badge_uncapped')) ? t('deck.fps_badge_uncapped') : 'UNCAPPED (KHÔNG GIỚI HẠN)';
      } else {
        badge.setAttribute('data-i18n', 'deck.fps_badge_limit');
        badge.setAttribute('data-i18n-params', JSON.stringify({ fps: currentFpsLimit }));
        badge.textContent = (typeof t === 'function' && t('deck.fps_badge_limit', { fps: currentFpsLimit })) ? t('deck.fps_badge_limit', { fps: currentFpsLimit }) : `LIMIT: ${currentFpsLimit} FPS`;
      }
    }
    const customInput = document.getElementById('customFpsLimitInput');
    if (customInput && document.activeElement !== customInput) {
      customInput.value = isUncapped ? '' : String(currentFpsLimit);
    }
    const inpHostFps = document.getElementById('inpHostFpsLimit');
    if (inpHostFps && document.activeElement !== inpHostFps) {
      inpHostFps.value = String(currentFpsLimit);
    }
    document.querySelectorAll('#fpsLimitPills .fps-pill').forEach(p => {
      const pVal = parseInt(p.getAttribute('data-fps-limit') || '-1', 10);
      p.classList.toggle('active', pVal === currentFpsLimit);
    });
    if (qualitySelector) {
      updateQualityMenuUI(qualitySelector.value || 'balanced');
    }
  }

  function sendFpsAndEncoderConfig() {
    hasExplicitFpsOverride = true;
    try {
      localStorage.setItem('meikova_fps_explicit', '1');
    } catch (_) {}
    syncFpsLimitUI(currentFpsLimit);
    const isUncapped = !currentFpsLimit || currentFpsLimit <= 0;
    // Immediately reset client FPS measurement window & scheduled render timer so new limit takes effect in 0ms
    frameCount = 0;
    lastFpsUpdate = performance.now();
    lastAcceptedFrameTickTime = 0;
    fpsTokenBucket = Math.max(6, Math.ceil((currentFpsLimit || 60) * 0.15));
    lastTokenRefillTime = performance.now();
    if (scheduledLimitRenderTimer) {
      clearTimeout(scheduledLimitRenderTimer);
      scheduledLimitRenderTimer = null;
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'set_fps_limit',
        fps_limit: isUncapped ? 0 : currentFpsLimit,
        uncapped: isUncapped,
        encoder_mode: currentEncoderMode,
        static_cache: isStaticCacheEnabled,
        stream_mode: currentStreamMode
      }));
    }
    saveActivePairSettingsPatch({
      fpsLimit: isUncapped ? 0 : currentFpsLimit,
      hasExplicitFps: true,
      encoderMode: currentEncoderMode,
      staticCache: isStaticCacheEnabled,
      streamMode: currentStreamMode
    });
  }

  // Initialize FPS Limit UI state from persisted session setting
  syncFpsLimitUI(currentFpsLimit);

  document.querySelectorAll('#fpsLimitPills .fps-pill').forEach(pill => {
    pill.addEventListener('click', (e) => {
      e.stopPropagation();
      currentFpsLimit = parseInt(pill.getAttribute('data-fps-limit') || '0', 10) || 0;
      sendFpsAndEncoderConfig();
      showToast(currentFpsLimit > 0 ? t('toast.fps_limit_set', { fps: currentFpsLimit }) : t('toast.fps_uncapped_set'), 'info');
    });
  });

  const customFpsLimitInput = document.getElementById('customFpsLimitInput');
  const btnSetLimitFps = document.getElementById('btnSetLimitFps');
  function applyCustomFpsLimitFromInput() {
    const rawVal = customFpsLimitInput ? customFpsLimitInput.value.trim() : '';
    const parsed = rawVal === '' ? 0 : parseInt(rawVal, 10);
    if (isNaN(parsed) || parsed <= 0) {
      currentFpsLimit = 0;
    } else {
      currentFpsLimit = Math.min(1000, Math.max(1, parsed));
    }
    sendFpsAndEncoderConfig();
    showToast(currentFpsLimit > 0 ? t('toast.fps_custom_applied', { fps: currentFpsLimit }) : t('toast.fps_uncapped_set'), 'success');
  }
  btnSetLimitFps?.addEventListener('click', (e) => {
    e.stopPropagation();
    applyCustomFpsLimitFromInput();
  });
  customFpsLimitInput?.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      applyCustomFpsLimitFromInput();
    }
  });

  // Quality Preset Selection in Menu
  document.querySelectorAll('#qualityMenuDropdown .quality-menu-item').forEach(btn => {
    btn.addEventListener('click', () => {
      const preset = btn.getAttribute('data-preset');
      hasUserManuallySelectedQuality = (preset !== 'auto_sync');
      if (qualitySelector) {
        qualitySelector.value = preset;
        qualitySelector.dispatchEvent(new Event('change'));
      }
      updateQualityMenuUI(preset);
      if (qualityMenuDropdown) qualityMenuDropdown.classList.add('hidden');
      if (btnQualityMenu) btnQualityMenu.classList.remove('btn-active');
    });
  });

  let qualityPresetReqId = 0;

  // --- QUALITY & RESOLUTION PRESET ---
  qualitySelector.addEventListener('change', () => {
    const activePreset = qualitySelector.value;
    hasUserManuallySelectedQuality = (activePreset !== 'auto_sync');
    updateQualityMenuUI(activePreset);
    saveActivePairSettingsPatch({
      qualityPreset: activePreset,
      hasManualQuality: hasUserManuallySelectedQuality,
      ...(activePreset === 'native_1to1' || activePreset === 'native_120_1to1' ? { fitMode: false } : {})
    });
    if (!isConnected) return;
    const preset = qualitySelector.value;
    if (preset === 'auto_sync') {
      syncDisplayProfileWithHost(false);
      return;
    }

    if (preset === 'native_1to1' || preset === 'native_120_1to1') {
      setDisplayScaleMode(false);
    }

    // Flush stale pending frame immediately (ACK to preserve Host frames_in_flight)
    if (pendingFrameBlob !== null) {
      pendingFrameBlob = null;
      sendFastControl({ type: 'frame_ack', dropped: true, ts: Date.now() });
    }

    const presetPayload = {
      type: 'set_quality_preset',
      preset: preset,
      encoder_mode: currentEncoderMode,
      static_cache: isStaticCacheEnabled,
      stream_mode: currentStreamMode,
      req_id: ++qualityPresetReqId
    };
    if (hasExplicitFpsOverride) {
      presetPayload.fps_limit = currentFpsLimit > 0 ? currentFpsLimit : 0;
      presetPayload.uncapped = currentFpsLimit <= 0;
    }
    ws.send(JSON.stringify(presetPayload));

    const presetKeyMap = {
      'native_1to1': 'deck.quality_native_1to1',
      'native_120_1to1': 'deck.quality_native_120_1to1',
      'auto_sync': 'deck.quality_auto_sync',
      'extreme_144': 'deck.quality_extreme_144',
      'ultra_120': 'deck.quality_ultra_120',
      'wan_60_turbo': 'deck.quality_wan_60_turbo',
      'speed_60': 'deck.quality_speed',
      'crisp_2k_4k': 'deck.quality_crisp_2k_4k',
      'crisp_hd': 'deck.quality_hd',
      'balanced': 'deck.quality_balanced',
      'eco': 'deck.quality_eco',
      'grayscale': 'deck.quality_grayscale'
    };
    const presetFallbackVi = {
      'native_1to1': '1:1 Chuẩn gốc (Lossless 4:4:4)',
      'native_120_1to1': '1:1 @ 120 FPS Turbo',
      'auto_sync': 'Tự động đồng bộ (Auto-Sync)',
      'extreme_144': '144 FPS Extreme',
      'ultra_120': '120 FPS Siêu mượt',
      'wan_60_turbo': 'WAN 60 FPS Turbo',
      'speed_60': 'Ưu tiên Phản hồi (Low-Latency Q58)',
      'crisp_2k_4k': 'Siêu nét 2K / 4K (Ultra Q95)',
      'crisp_hd': 'Sắc nét Cao (High Q82)',
      'balanced': 'Tiêu chuẩn (Balanced Q70)',
      'eco': 'Tiết kiệm Băng thông (ECO 540p)',
      'grayscale': 'Đơn sắc siêu nhẹ (Mono)'
    };
    const key = presetKeyMap[preset] || ('deck.quality_' + preset);
    const friendlyName = (window.MeikovaI18n ? window.MeikovaI18n.t(key) : null) || presetFallbackVi[preset] || preset;

    showToast(t('toast.preset_switching', { preset: friendlyName }), 'info');
  });

  // --- 1-CLICK DISPLAY AUTO-SYNC ---
  btnSyncDisplay?.addEventListener('click', () => {
    syncDisplayProfileWithHost(false);
  });

  // --- SCALE & FULLSCREEN ---
  btnScaleToggle.addEventListener('click', () => {
    setDisplayScaleMode(!isFitMode);
    savedPairFitMode = isFitMode;
    saveActivePairSettingsPatch({ fitMode: isFitMode });
    showToast(isFitMode ? t('toast.fit_mode') : t('toast.pixel_perfect_mode'), 'info');
  });

  btnFullscreen.addEventListener('click', async () => {
    if (!document.fullscreenElement) {
      try {
        await remoteSection.requestFullscreen();
        if (navigator.keyboard && navigator.keyboard.lock) {
          await navigator.keyboard.lock(['AltLeft', 'AltRight', 'Tab', 'Escape', 'MetaLeft', 'MetaRight', 'ControlLeft', 'ControlRight']);
        }
        showToast(t('toast.fullscreen_keys_locked'), 'info');
      } catch (err) {
        remoteSection.requestFullscreen().catch(() => {});
      }
    } else {
      if (navigator.keyboard && navigator.keyboard.unlock) {
        navigator.keyboard.unlock();
      }
      document.exitFullscreen().catch(() => {});
    }
  });

  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && navigator.keyboard && navigator.keyboard.unlock) {
      navigator.keyboard.unlock();
    }
  });

  function applyCanvasTransform() {
    viewportBox.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
  }

  // --- INACTIVITY DIMMING FOR THE FLOATING DECK ---
  function resetDeckIdle() {
    floatingDeck.classList.remove('dimmed');
    clearTimeout(idleTimer);
    if (currentView === 'remote' && isConnected) {
      idleTimer = setTimeout(() => {
        if (!floatingDeck.matches(':hover') && !powerMenuDropdown.matches(':hover') && !(deckModeDropdown && deckModeDropdown.matches(':hover')) && !(qualityMenuDropdown && qualityMenuDropdown.matches(':hover'))) {
          floatingDeck.classList.add('dimmed');
        }
      }, 3500);
    }
  }

  remoteSection.addEventListener('mousemove', resetDeckIdle);
  remoteSection.addEventListener('mousedown', resetDeckIdle);
  remoteSection.addEventListener('touchstart', resetDeckIdle, { passive: true });
  floatingDeck.addEventListener('touchstart', resetDeckIdle, { passive: true });

  // --- MOUSE & TOUCH TRACKING & COORDINATE CONVERSION ---
  function getNormalizedCoords(e) {
    const rect = remoteCanvas.getBoundingClientRect();
    const clientX = e.clientX ?? (e.touches && e.touches[0] ? e.touches[0].clientX : 0);
    const clientY = e.clientY ?? (e.touches && e.touches[0] ? e.touches[0].clientY : 0);
    const spanW = Math.max(1, rect.width - 1);
    const spanH = Math.max(1, rect.height - 1);
    let normX = Math.max(0.0, Math.min(1.0, (clientX - rect.left) / spanW));
    let normY = Math.max(0.0, Math.min(1.0, (clientY - rect.top) / spanH));
    // Snap within 2 CSS px of canvas edges to exact 0.0 / 1.0 (handles fractional 125%/150% DPI &
    // guarantees reaching Host y = height - 1 so Windows Auto-Hide Taskbar reliably triggers!)
    if (clientX <= rect.left + 1.5) normX = 0.0;
    else if (clientX >= rect.right - 2.0) normX = 1.0;
    if (clientY <= rect.top + 1.5) normY = 0.0;
    else if (clientY >= rect.bottom - 2.0) normY = 1.0;
    return {
      x: normX,
      y: normY,
      pixelX: normX * remoteCanvas.width,
      pixelY: normY * remoteCanvas.height
    };
  }

  // --- TOUCH FEEDBACK & RIPPLE GENERATOR ---
  function showTouchRipple(clientX, clientY, type = 'left') {
    const ripple = document.createElement('div');
    ripple.className = `touch-ripple touch-ripple--${type}`;
    ripple.style.left = `${clientX}px`;
    ripple.style.top = `${clientY}px`;
    document.body.appendChild(ripple);
    setTimeout(() => ripple.remove(), 450);
  }

  // --- MOBILE TOUCH CONTROLLER (Direct Tap / Multi-touch Gestures: 2-Finger Pan & Pinch, 2-Finger Tap Right Click, Hold-and-Drag) ---
  let mobileTouchMode = 'direct'; // 'direct' | 'trackpad'
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartTime = 0;
  let touchLastX = 0;
  let touchLastY = 0;
  let longPressTimer = null;
  let isLongPressTriggered = false;
  let isHoldDragActive = false;
  let lastTapTime = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let touchMoveThrottle = 0;

  // Two-finger multi-touch tracking
  let touchStartMidX = 0;
  let touchStartMidY = 0;
  let touchLastMidX = 0;
  let touchLastMidY = 0;
  let twoFingerTouchStartTime = 0;
  let twoFingerMoved = false;

  // Three-finger tracking
  let threeFingerTouchStartTime = 0;
  let threeFingerMoved = false;

  remoteCanvas.addEventListener('touchstart', (e) => {
    resetDeckIdle();
    if (e.touches.length === 1) {
      const t = e.touches[0];
      touchStartX = t.clientX;
      touchStartY = t.clientY;
      touchLastX = t.clientX;
      touchLastY = t.clientY;
      touchStartTime = performance.now();
      isLongPressTriggered = false;
      isHoldDragActive = false;

      // 380ms Hold timer: activates Hold-and-Drag (Mouse Left Down) if user holds and then moves
      if (longPressTimer) clearTimeout(longPressTimer);
      longPressTimer = setTimeout(() => {
        if (!isConnected) return;
        isLongPressTriggered = true;
        isHoldDragActive = true;
        if (navigator.vibrate) {
          try { navigator.vibrate(35); } catch {}
        }
        showTouchRipple(touchStartX, touchStartY, 'left');
        const coords = getNormalizedCoords({ clientX: touchStartX, clientY: touchStartY });
        ws.send(JSON.stringify({ type: 'mouse_move', x: coords.x, y: coords.y }));
        ws.send(JSON.stringify({ type: 'mouse_down', button: 0 }));
      }, 380);
    } else if (e.touches.length === 2) {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      if (isHoldDragActive) {
        isHoldDragActive = false;
        if (isConnected && ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'mouse_up', button: 0 }));
        }
      }
      e.preventDefault();
      const p1 = e.touches[0];
      const p2 = e.touches[1];
      touchStartDist = Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY);
      touchStartScale = scale;
      touchStartMidX = (p1.clientX + p2.clientX) / 2;
      touchStartMidY = (p1.clientY + p2.clientY) / 2;
      touchLastMidX = touchStartMidX;
      touchLastMidY = touchStartMidY;
      twoFingerTouchStartTime = performance.now();
      twoFingerMoved = false;
    } else if (e.touches.length === 3) {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      e.preventDefault();
      threeFingerTouchStartTime = performance.now();
      threeFingerMoved = false;
    }
  }, { passive: false });

  remoteCanvas.addEventListener('touchmove', (e) => {
    resetDeckIdle();
    if (e.touches.length === 1) {
      const t = e.touches[0];
      const moveDist = Math.hypot(t.clientX - touchStartX, t.clientY - touchStartY);
      if (!isHoldDragActive && moveDist > 12) {
        if (longPressTimer) {
          clearTimeout(longPressTimer);
          longPressTimer = null;
        }
      }

      if (!isConnected) return;
      const now = performance.now();
      if (now - touchMoveThrottle < 20) return;
      touchMoveThrottle = now;

      const coords = getNormalizedCoords(t);
      if (isHoldDragActive) {
        // Dragging with left mouse button held down (select text, move window, drag file)
        ws.send(JSON.stringify({ type: 'mouse_move', x: coords.x, y: coords.y }));
      } else if (mobileTouchMode === 'direct') {
        ws.send(JSON.stringify({ type: 'mouse_move', x: coords.x, y: coords.y }));
      }
      touchLastX = t.clientX;
      touchLastY = t.clientY;
    } else if (e.touches.length === 2) {
      e.preventDefault();
      const p1 = e.touches[0];
      const p2 = e.touches[1];
      const currDist = Math.hypot(p2.clientX - p1.clientX, p2.clientY - p1.clientY);
      const currMidX = (p1.clientX + p2.clientX) / 2;
      const currMidY = (p1.clientY + p2.clientY) / 2;

      const dx = currMidX - touchLastMidX;
      const dy = currMidY - touchLastMidY;
      const distDiff = Math.abs(currDist - touchStartDist);
      const midDist = Math.hypot(currMidX - touchStartMidX, currMidY - touchStartMidY);

      if (midDist > 8 || distDiff > 10) {
        twoFingerMoved = true;
      }

      // Two-finger Pan: Fluidly move remote desktop viewport
      panX += dx;
      panY += dy;

      // Two-finger Pinch Zoom (anchored scale adjustment)
      if (touchStartDist > 0 && distDiff > 8) {
        const targetScale = touchStartScale * (currDist / touchStartDist);
        scale = Math.max(0.4, Math.min(5.0, targetScale));
      }

      applyCanvasTransform();

      touchLastMidX = currMidX;
      touchLastMidY = currMidY;
    } else if (e.touches.length === 3) {
      threeFingerMoved = true;
    }
  }, { passive: false });

  remoteCanvas.addEventListener('touchend', (e) => {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }

    // 1. Release Hold & Drag if it was active
    if (isHoldDragActive) {
      isHoldDragActive = false;
      isLongPressTriggered = false;
      if (isConnected && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'mouse_up', button: 0 }));
      }
      return;
    }

    // 2. Three-finger Tap -> Toggle Preferred Keyboard (Phone Native Soft KB or Virtual OSK)
    if (e.touches.length === 0 && threeFingerTouchStartTime > 0) {
      const elapsed3 = performance.now() - threeFingerTouchStartTime;
      threeFingerTouchStartTime = 0;
      if (elapsed3 < 320 && !threeFingerMoved) {
        e.preventDefault();
        if (navigator.vibrate) try { navigator.vibrate([25, 40, 25]); } catch {}
        const pref = localStorage.getItem('meikova_keyboard_pref') || 'phone';
        if (pref === 'osk') {
          if (oskOverlay) {
            const isHidden = oskOverlay.classList.contains('hidden');
            oskOverlay.classList.toggle('hidden', !isHidden);
            btnToggleOSK?.classList.toggle('btn-active', isHidden);
            updateKeyboardMenuUI();
          }
        } else {
          if (document.activeElement === mobileVirtualInput) {
            closeMobileSoftKeyboard();
          } else {
            openMobileSoftKeyboard();
          }
        }
        return;
      }
    }

    // 3. Two-finger Tap -> Right Click at Midpoint
    if (e.touches.length === 0 && twoFingerTouchStartTime > 0) {
      const elapsed2 = performance.now() - twoFingerTouchStartTime;
      twoFingerTouchStartTime = 0;
      if (elapsed2 < 300 && !twoFingerMoved) {
        e.preventDefault();
        if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) return;
        if (navigator.vibrate) try { navigator.vibrate(45); } catch {}
        showTouchRipple(touchStartMidX, touchStartMidY, 'right');
        const coords = getNormalizedCoords({ clientX: touchStartMidX, clientY: touchStartMidY });
        ws.send(JSON.stringify({ type: 'mouse_move', x: coords.x, y: coords.y }));
        ws.send(JSON.stringify({ type: 'mouse_down', button: 2 }));
        setTimeout(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'mouse_up', button: 2 }));
          }
        }, 40);
        return;
      }
    }

    // 4. Single-finger Tap -> Left Click or Double Click
    if (e.changedTouches.length === 1 && e.touches.length === 0) {
      const t = e.changedTouches[0];
      const dist = Math.hypot(t.clientX - touchStartX, t.clientY - touchStartY);
      const duration = performance.now() - touchStartTime;

      if (dist <= 12 && duration < 380) {
        e.preventDefault();
        if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) return;

        const coords = getNormalizedCoords(t);
        const now = performance.now();
        const isDoubleTap = (now - lastTapTime < 320) && (Math.hypot(t.clientX - lastTapX, t.clientY - lastTapY) < 25);
        lastTapTime = now;
        lastTapX = t.clientX;
        lastTapY = t.clientY;

        showTouchRipple(t.clientX, t.clientY, 'left');

        // Send mouse position & click
        ws.send(JSON.stringify({ type: 'mouse_move', x: coords.x, y: coords.y }));
        ws.send(JSON.stringify({ type: 'mouse_down', button: 0 }));
        setTimeout(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'mouse_up', button: 0 }));
          }
          if (isDoubleTap) {
            // Second tap for native OS double click
            setTimeout(() => {
              if (ws && ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'mouse_down', button: 0 }));
                setTimeout(() => {
                  if (ws && ws.readyState === WebSocket.OPEN) {
                    ws.send(JSON.stringify({ type: 'mouse_up', button: 0 }));
                  }
                }, 35);
              }
            }, 60);
          }
        }, 35);
      }
    }
  }, { passive: false });

  remoteCanvas.addEventListener('touchcancel', () => {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    if (isHoldDragActive) {
      isHoldDragActive = false;
      if (isConnected) {
        sendFastControl({ type: 'mouse_up', button: 0 });
      }
    }
    activeMouseButtons.delete(0);
  }, { passive: true });

  // --- CURSOR SYNCHRONIZATION ---
  let currentHostCursor = 'default';

  function applyHostCursor(cursorName) {
    currentHostCursor = cursorName || 'default';
    if (remoteCanvas && !isCanvasPanning) {
      remoteCanvas.style.cursor = currentHostCursor;
    }
    document.querySelectorAll('.monitor-tile canvas').forEach(c => {
      c.style.cursor = currentHostCursor;
    });
  }

  let lastMove = 0;
  let lastSentMouseX = -1;
  let lastSentMouseY = -1;
  let pendingMouseMoveCoords = null;
  let mouseMoveTrailingTimer = null;
  let isCanvasPanning = false;
  let panStartX = 0;
  let panStartY = 0;

  function flushMouseMove(coords) {
    if (!isRemoteInputReady() || !coords) return;
    const isEdge = (coords.x === 0 || coords.x === 1 || coords.y === 0 || coords.y === 1);
    const isExactSame = (coords.x === lastSentMouseX && coords.y === lastSentMouseY);
    if (isExactSame || (!isEdge && Math.abs(coords.x - lastSentMouseX) < 0.0004 && Math.abs(coords.y - lastSentMouseY) < 0.0004)) return;
    lastSentMouseX = coords.x;
    lastSentMouseY = coords.y;
    lastMove = performance.now();
    // 14-byte MKI1 compact binary mouse move (5x smaller than JSON, zero JSON parse overhead)
    sendBinaryInput(1, 0, coords.x, coords.y, 0, 0);
  }

  function dispatchRemotePointerMove(e, forceImmediate = false) {
    if (!isRemoteInputReady() || isCanvasPanning) return;
    const coords = getNormalizedCoords(e);

    if (isLaserActive) {
      laserPos.x = coords.pixelX;
      laserPos.y = coords.pixelY;
    }

    const isEdge = (coords.x === 0 || coords.x === 1 || coords.y === 0 || coords.y === 1);
    const now = performance.now();
    const isP2POpen = isP2PCtrlUsable();
    const minInterval = isP2POpen ? 8 : ((ws && ws.bufferedAmount > 64 * 1024) ? 28 : 12); // 120Hz P2P, ~83Hz clean WS, ~35Hz congested
    if (forceImmediate || isEdge || now - lastMove >= minInterval) {
      pendingMouseMoveCoords = null;
      if (mouseMoveTrailingTimer) {
        clearTimeout(mouseMoveTrailingTimer);
        mouseMoveTrailingTimer = null;
      }
      flushMouseMove(coords);
    } else {
      pendingMouseMoveCoords = coords;
      if (!mouseMoveTrailingTimer) {
        mouseMoveTrailingTimer = setTimeout(() => {
          mouseMoveTrailingTimer = null;
          if (pendingMouseMoveCoords) {
            const c = pendingMouseMoveCoords;
            pendingMouseMoveCoords = null;
            flushMouseMove(c);
          }
        }, minInterval);
      }
    }
  }

  remoteCanvas.addEventListener('mousemove', (e) => {
    dispatchRemotePointerMove(e, false);
  });

  // Track edge overshoot into fullscreen/fit-mode black letterbox bars so moving to bottom/top/left/right
  // screen borders always drives the remote cursor to the exact edge pixel (un-hides Windows Auto-Hide Taskbar).
  remoteSection.addEventListener('mousemove', (e) => {
    if (!isConnected || currentView !== 'remote' || isCanvasPanning) return;
    if (e.target === remoteSection || e.target === remoteCanvas.parentElement) {
      dispatchRemotePointerMove(e, false);
    }
  });

  remoteCanvas.addEventListener('mouseleave', (e) => {
    if (!isConnected || currentView !== 'remote' || isCanvasPanning) return;
    const rel = e.relatedTarget;
    // If cursor exited off the canvas into letterbox/viewport edge (not onto a UI control), snap final edge coord
    if (!rel || rel === remoteSection || rel === remoteCanvas.parentElement) {
      dispatchRemotePointerMove(e, true);
    }
  });

  remoteCanvas.addEventListener('mouseenter', () => {
    if (!isCanvasPanning) {
      remoteCanvas.style.cursor = currentHostCursor;
    }
  });

  const activeMouseButtons = new Set();
  const pressedRemoteVks = new Map();

  function releaseAllHeldRemoteInputs(sendOverWs = true) {
    if (mouseMoveTrailingTimer) {
      clearTimeout(mouseMoveTrailingTimer);
      mouseMoveTrailingTimer = null;
    }
    pendingMouseMoveCoords = null;
    if (typeof wheelFlushTimer !== 'undefined' && wheelFlushTimer) {
      clearTimeout(wheelFlushTimer);
      wheelFlushTimer = null;
    }
    if (typeof longPressTimer !== 'undefined' && longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    if (typeof isCanvasPanning !== 'undefined') isCanvasPanning = false;
    if (typeof isHoldDragActive !== 'undefined') isHoldDragActive = false;

    if (sendOverWs && isConnected) {
      pressedRemoteVks.forEach((vk, code) => {
        sendFastControl({
          type: 'key_up',
          code: code,
          vk: vk,
          is_extended: EXTENDED_KEY_CODES.has(code)
        });
      });
      activeMouseButtons.forEach((btn) => {
        sendFastControl({ type: 'mouse_up', button: btn });
      });
    }
    pressedRemoteVks.clear();
    activeMouseButtons.clear();
  }

  window.addEventListener('blur', () => releaseAllHeldRemoteInputs(true));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) releaseAllHeldRemoteInputs(true);
  });

  remoteCanvas.addEventListener('mousedown', (e) => {
    if (!isRemoteInputReady()) return;
    if (e.button === 1 || (e.altKey && e.button === 0)) {
      isCanvasPanning = true;
      panStartX = e.clientX - panX;
      panStartY = e.clientY - panY;
      remoteCanvas.style.cursor = 'grabbing';
      e.preventDefault();
      return;
    }
    e.preventDefault();
    remoteCanvas.focus();
    markInteractiveInputSent();
    const coords = getNormalizedCoords(e);
    pendingMouseMoveCoords = null;
    if (mouseMoveTrailingTimer) {
      clearTimeout(mouseMoveTrailingTimer);
      mouseMoveTrailingTimer = null;
    }
    lastSentMouseX = coords.x;
    lastSentMouseY = coords.y;
    lastMove = performance.now();
    activeMouseButtons.add(e.button);
    sendFastControl({
      type: 'mouse_down',
      button: e.button,
      x: coords.x,
      y: coords.y
    });
  });

  window.addEventListener('mousemove', (e) => {
    if (isCanvasPanning) {
      panX = e.clientX - panStartX;
      panY = e.clientY - panStartY;
      applyCanvasTransform();
      e.preventDefault();
      return;
    }
    // Keep dragging smoothly even when pointer crosses outside canvas edge
    if (activeMouseButtons.size > 0 && isConnected && e.target !== remoteCanvas) {
      const coords = getNormalizedCoords(e);
      const now = performance.now();
      if (now - lastMove >= 16) {
        flushMouseMove(coords);
      } else {
        pendingMouseMoveCoords = coords;
      }
    }
  });

  window.addEventListener('mouseup', (e) => {
    if (isCanvasPanning && (e.button === 1 || e.button === 0)) {
      isCanvasPanning = false;
      remoteCanvas.style.cursor = currentHostCursor;
      e.preventDefault();
      return;
    }
    if (activeMouseButtons.has(e.button) && isConnected && ws && ws.readyState === WebSocket.OPEN) {
      activeMouseButtons.delete(e.button);
      const coords = getNormalizedCoords(e);
      pendingMouseMoveCoords = null;
      if (mouseMoveTrailingTimer) {
        clearTimeout(mouseMoveTrailingTimer);
        mouseMoveTrailingTimer = null;
      }
      lastSentMouseX = coords.x;
      lastSentMouseY = coords.y;
      sendFastControl({
        type: 'mouse_up',
        button: e.button,
        x: coords.x,
        y: coords.y
      });
    }
  });

  remoteCanvas.addEventListener('mouseup', (e) => {
    if (!isConnected) return;
    e.preventDefault();
    if (mouseMoveTrailingTimer) {
      clearTimeout(mouseMoveTrailingTimer);
      mouseMoveTrailingTimer = null;
    }
    pendingMouseMoveCoords = null;
    if (!activeMouseButtons.has(e.button)) return;
    activeMouseButtons.delete(e.button);
    const coords = getNormalizedCoords(e);
    lastSentMouseX = coords.x;
    lastSentMouseY = coords.y;
    sendFastControl({
      type: 'mouse_up',
      button: e.button,
      x: coords.x,
      y: coords.y
    });
  });

  remoteCanvas.addEventListener('contextmenu', e => e.preventDefault());

  let wheelAccumY = 0;
  let wheelAccumX = 0;
  let wheelLastCoords = null;
  let wheelFlushTimer = null;

  let lastWheelImmediateMs = 0;

  function flushRemoteWheel() {
    wheelFlushTimer = null;
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      wheelAccumY = 0;
      wheelAccumX = 0;
      return;
    }
    const dy = Math.max(-32767, Math.min(32767, Math.round(wheelAccumY)));
    const dx = Math.max(-32767, Math.min(32767, Math.round(wheelAccumX)));
    const c = wheelLastCoords;
    wheelAccumY = 0;
    wheelAccumX = 0;
    if (dy !== 0 || dx !== 0) {
      lastWheelImmediateMs = performance.now();
      if (typeof sendBinaryInput === 'function') {
        sendBinaryInput(4, 0, c ? c.x : 0, c ? c.y : 0, dx, dy);
      } else {
        const pkt = { type: 'mouse_wheel', delta_y: dy, delta_x: dx };
        if (c) {
          pkt.x = c.x;
          pkt.y = c.y;
        }
        sendFastControl(pkt);
      }
    }
  }

  remoteCanvas.addEventListener('wheel', (e) => {
    if (!isConnected) return;
    e.preventDefault();
    markInteractiveInputSent();
    const scaleMult = e.deltaMode === 1 ? 40 : (e.deltaMode === 2 ? 400 : 1);
    wheelAccumY += -e.deltaY * scaleMult;
    wheelAccumX += e.deltaX * scaleMult;
    wheelLastCoords = getNormalizedCoords(e);
    const nowW = performance.now();
    // Leading-edge 0ms dispatch for the first scroll notch; coalesce rapid bursts every 12ms
    if (!wheelFlushTimer && (nowW - lastWheelImmediateMs) >= 12) {
      flushRemoteWheel();
    } else if (!wheelFlushTimer) {
      wheelFlushTimer = setTimeout(flushRemoteWheel, 12);
    }
  }, { passive: false });

  // --- LASER POINTER OVERLAY RENDERING ---
  btnToggleLaser.addEventListener('click', () => {
    isLaserActive = !isLaserActive;
    btnToggleLaser.classList.toggle('btn-active', isLaserActive);
    if (isLaserActive) {
      startLaserLoop();
    } else {
      cancelAnimationFrame(laserAnimId);
      laserCtx.clearRect(0, 0, laserCanvas.width, laserCanvas.height);
    }
  });

  function startLaserLoop() {
    function drawLaser() {
      if (!isLaserActive) return;
      laserCtx.clearRect(0, 0, laserCanvas.width, laserCanvas.height);

      if (laserPos.x >= 0 && laserPos.y >= 0) {
        laserCtx.save();
        const rad = 20;
        const grad = laserCtx.createRadialGradient(laserPos.x, laserPos.y, 2, laserPos.x, laserPos.y, rad);
        grad.addColorStop(0, 'rgba(239, 68, 68, 1)');
        grad.addColorStop(0.4, 'rgba(239, 68, 68, 0.7)');
        grad.addColorStop(1, 'rgba(239, 68, 68, 0)');
        laserCtx.fillStyle = grad;
        laserCtx.beginPath();
        laserCtx.arc(laserPos.x, laserPos.y, rad, 0, Math.PI * 2);
        laserCtx.fill();

        laserCtx.fillStyle = '#FFFFFF';
        laserCtx.beginPath();
        laserCtx.arc(laserPos.x, laserPos.y, 3, 0, Math.PI * 2);
        laserCtx.fill();
        laserCtx.restore();
      }
      laserAnimId = requestAnimationFrame(drawLaser);
    }
    laserAnimId = requestAnimationFrame(drawLaser);
  }

  // --- WEBCAM (FACE CAM PIP) ---
  btnToggleCam.addEventListener('click', () => toggleWebcam());

  async function toggleWebcam() {
    if (isWebcamActive) {
      stopWebcam();
      showToast(t('toast.cam_off'), 'info');
    } else {
      await startWebcam();
    }
  }

  async function startWebcam() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast(t('toast.webcam_not_supported'), 'error');
      return;
    }
    try {
      webcamStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
        audio: false
      });
      webcamVideo.srcObject = webcamStream;
      await webcamVideo.play();
      isWebcamActive = true;
      webcamContainer.classList.remove('hidden');
      camSvgOff.classList.add('hidden');
      camSvgOn.classList.remove('hidden');
      btnToggleCam.classList.add('btn-active');
      showToast(t('toast.cam_on'), 'success');
    } catch (err) {
      showToast(t('toast.cam_error', { error: err.message }), 'error');
      stopWebcam();
    }
  }

  function stopWebcam() {
    isWebcamActive = false;
    if (webcamStream) {
      try {
        webcamStream.getTracks().forEach(t => t.stop());
      } catch {}
      webcamStream = null;
    }
    if (webcamVideo) {
      webcamVideo.srcObject = null;
    }
    if (webcamContainer) {
      webcamContainer.classList.add('hidden');
    }
    if (camSvgOff && camSvgOn) {
      camSvgOff.classList.remove('hidden');
      camSvgOn.classList.add('hidden');
    }
    if (btnToggleCam) {
      btnToggleCam.classList.remove('btn-active');
    }
  }

  // --- SESSION RECORDING (WEBM) ---
  btnRecord.addEventListener('click', () => {
    if (!isConnected) {
      showToast(t('toast.connect_before_record'), 'info');
      return;
    }
    if (isRecording) {
      stopRecording();
    } else {
      startRecording();
    }
  });

  function startRecording() {
    try {
      const liveVideoEl = document.getElementById('remoteVideo');
      const isWebRtcVideoActive = Boolean(liveVideoEl && !liveVideoEl.classList.contains('hidden') && liveVideoEl.srcObject);
      const sourceEl = isWebRtcVideoActive ? liveVideoEl : remoteCanvas;
      const getSourceDims = () => isWebRtcVideoActive
        ? { w: liveVideoEl.videoWidth || 1920, h: liveVideoEl.videoHeight || 1080 }
        : { w: remoteCanvas.width || 1920, h: remoteCanvas.height || 1080 };
      let stream;
      if (isWebcamActive && webcamVideo && webcamVideo.readyState >= 2) {
        const recCanvas = document.createElement('canvas');
        const initDims = getSourceDims();
        recCanvas.width = initDims.w;
        recCanvas.height = initDims.h;
        const recCtx = recCanvas.getContext('2d');

        function renderComposite() {
          if (!isRecording) return;
          const dims = getSourceDims();
          if (recCanvas.width !== dims.w || recCanvas.height !== dims.h) {
            recCanvas.width = dims.w;
            recCanvas.height = dims.h;
          }

          // 1. Remote screen (WebRTC video or Canvas)
          recCtx.drawImage(sourceEl, 0, 0, recCanvas.width, recCanvas.height);

          // 2. Face Cam PiP (bottom right corner)
          if (isWebcamActive && webcamVideo.readyState >= 2) {
            const pipW = Math.max(240, Math.round(recCanvas.width * 0.22));
            const aspect = (webcamVideo.videoWidth && webcamVideo.videoHeight)
              ? (webcamVideo.videoWidth / webcamVideo.videoHeight)
              : (16 / 9);
            const pipH = Math.round(pipW / aspect);
            const margin = Math.round(recCanvas.width * 0.02);
            const pipX = recCanvas.width - pipW - margin;
            const pipY = recCanvas.height - pipH - margin;
            const radius = 12;

            recCtx.save();
            recCtx.shadowColor = 'rgba(0, 0, 0, 0.7)';
            recCtx.shadowBlur = 16;
            recCtx.shadowOffsetX = 0;
            recCtx.shadowOffsetY = 6;

            recCtx.beginPath();
            if (recCtx.roundRect) {
              recCtx.roundRect(pipX, pipY, pipW, pipH, radius);
            } else {
              recCtx.rect(pipX, pipY, pipW, pipH);
            }
            recCtx.clip();

            // Mirror camera inside PiP
            recCtx.translate(pipX + pipW, pipY);
            recCtx.scale(-1, 1);
            recCtx.drawImage(webcamVideo, 0, 0, pipW, pipH);
            recCtx.restore();

            // PiP Border
            recCtx.save();
            recCtx.strokeStyle = '#83E8AC';
            recCtx.lineWidth = 3;
            recCtx.beginPath();
            if (recCtx.roundRect) {
              recCtx.roundRect(pipX, pipY, pipW, pipH, radius);
            } else {
              recCtx.rect(pipX, pipY, pipW, pipH);
            }
            recCtx.stroke();
            recCtx.restore();
          }

          recAnimId = requestAnimationFrame(renderComposite);
        }

        renderComposite();
        stream = recCanvas.captureStream(30);
      } else if (isWebRtcVideoActive && typeof liveVideoEl.captureStream === 'function') {
        stream = liveVideoEl.captureStream(30);
      } else {
        stream = remoteCanvas.captureStream(30);
      }

      recordedChunks = [];
      mediaRecorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recordedChunks.push(e.data);
      };
      mediaRecorder.onstop = () => {
        if (recAnimId) {
          cancelAnimationFrame(recAnimId);
          recAnimId = null;
        }
        const blob = new Blob(recordedChunks, { type: 'video/webm' });
        downloadBlob(blob, `meikova-relay-session-${Date.now()}.webm`);
        recordedChunks = [];
        showToast(t('toast.record_saved'), 'success');
      };
      mediaRecorder.start();
      isRecording = true;
      btnRecord.classList.add('btn-active');
      btnRecord.title = t('deck.recording_title');
      showToast(isWebcamActive ? t('toast.record_with_cam') : t('toast.record_started'), 'info');
    } catch (err) {
      if (recAnimId) {
        cancelAnimationFrame(recAnimId);
        recAnimId = null;
      }
      showToast(t('toast.generic_error', { message: err.message }), 'error');
    }
  }

  function stopRecording() {
    if (recAnimId) {
      cancelAnimationFrame(recAnimId);
      recAnimId = null;
    }
    if (isRecording && mediaRecorder && mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop();
      isRecording = false;
      btnRecord.classList.remove('btn-active');
      btnRecord.title = t('deck.btn_record_title');
    }
  }

  // --- CANVAS SCREENSHOT (PNG) ---
  btnScreenshot.addEventListener('click', () => {
    if (!isConnected) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    remoteCanvas.toBlob((blob) => {
      if (blob) {
        downloadBlob(blob, `meikova-relay-screen-${Date.now()}.png`);
        showToast(t('toast.screenshot_saved'), 'success');
      }
    }, 'image/png');
  });

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  // --- LIVE AUDIO STREAMING ENGINE (WASAPI/OPUS -> ADAPTIVE JITTER AUDIOWORKLET RING BUFFER) ---
  let isAudioStreaming = false;
  let hostHasAudioOutput = true;
  let hasAutoEnabledAudio = false;
  let audioContext = null;
  let audioWorkletNode = null;
  let audioWorkletLoading = false;
  let pendingWorkletChunks = [];
  let opusAudioDecoder = null;
  let opusConfiguredRate = 0;
  let opusConfiguredCh = 0;
  let opusDecodeTimestamp = 0;
  let lastMeasuredRttMs = 0;
  let lastWorkletRttSyncTs = 0;
  let nextAudioScheduledTime = 0;

  function resampleStereoLinear(leftIn, rightIn, srcRate, dstRate) {
    if (!srcRate || !dstRate || srcRate === dstRate || leftIn.length <= 1) {
      return { left: leftIn, right: rightIn };
    }
    const ratio = srcRate / dstRate;
    const outLen = Math.max(1, Math.round(leftIn.length / ratio));
    const outL = new Float32Array(outLen);
    const outR = new Float32Array(outLen);
    const maxIdx = leftIn.length - 1;
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const nextIdx = idx < maxIdx ? idx + 1 : maxIdx;
      outL[i] = leftIn[idx] + (leftIn[nextIdx] - leftIn[idx]) * frac;
      outR[i] = rightIn[idx] + (rightIn[nextIdx] - rightIn[idx]) * frac;
    }
    return { left: outL, right: outR };
  }

  function syncAudioWorkletJitterConfig(force = false) {
    if (!audioWorkletNode || !audioWorkletNode.port) return;
    const now = performance.now();
    if (!force && (now - lastWorkletRttSyncTs) < 2000) return;
    lastWorkletRttSyncTs = now;
    const rttMs = (typeof lastMeasuredRttMs === 'number' && Number.isFinite(lastMeasuredRttMs) && lastMeasuredRttMs > 0)
      ? lastMeasuredRttMs
      : 35;
    try {
      audioWorkletNode.port.postMessage({ type: 'config', rttMs });
    } catch (_) {}
  }

  function initAudioContext() {
    if (!audioContext) {
      audioContext = new (window.AudioContext || window.webkitAudioContext)({
        sampleRate: 48000,
        latencyHint: 'interactive'
      });
    }
    if (audioContext.state === 'suspended') {
      audioContext.resume().catch(() => {});
    }
    if (!audioWorkletNode && !audioWorkletLoading && audioContext.audioWorklet) {
      audioWorkletLoading = true;
      const workletSrc = `
class MeikovaAudioRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    const sr = (typeof sampleRate === 'number' && sampleRate > 0) ? sampleRate : 48000;
    this.sr = sr;
    this.capacity = Math.max(48000, Math.floor(sr * 1.0));
    this.left = new Float32Array(this.capacity);
    this.right = new Float32Array(this.capacity);
    this.writePos = 0;
    this.readPos = 0;
    this.available = 0;
    this.basePrimeMs = 85;
    this.underrunBoostMs = 0;
    this.smoothBlocksSinceUnderrun = 0;
    this.targetPrimeFrames = Math.floor(sr * 0.085);
    this.trimTargetFrames = Math.floor(sr * 0.10);
    this.maxTargetFrames = Math.floor(sr * 0.24);
    this.priming = true;
    this.fadeInRemaining = 0;
    this.fadeInTotal = 128;
    this.lastL = 0;
    this.lastR = 0;
    this._recomputeThresholds = () => {
      const primeMs = Math.min(240, Math.max(50, this.basePrimeMs + this.underrunBoostMs));
      const trimMs = Math.min(265, primeMs + 20);
      const maxMs = Math.min(480, Math.max(180, primeMs + 175));
      this.targetPrimeFrames = Math.floor(this.sr * (primeMs / 1000));
      this.trimTargetFrames = Math.floor(this.sr * (trimMs / 1000));
      this.maxTargetFrames = Math.floor(this.sr * (maxMs / 1000));
    };
    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'reset') {
        this.writePos = this.readPos = this.available = 0;
        this.priming = true;
        this.fadeInRemaining = 0;
        this.underrunBoostMs = 0;
        this.smoothBlocksSinceUnderrun = 0;
        this.lastL = this.lastR = 0;
        this._recomputeThresholds();
        return;
      }
      if (msg.type === 'config' && typeof msg.rttMs === 'number') {
        const rtt = msg.rttMs;
        this.basePrimeMs = rtt < 25 ? 55 : (rtt < 80 ? 85 : (rtt < 160 ? 125 : 165));
        this._recomputeThresholds();
        return;
      }
      if (msg.type === 'pcm_f32' && msg.left) {
        const l = msg.left;
        const r = msg.right || msg.left;
        const n = l.length;
        if (n <= 0) return;
        if (this.available + n > this.maxTargetFrames) {
          const drop = Math.min(this.available, (this.available + n) - this.trimTargetFrames);
          if (drop > 0) {
            const oldL = this.left[this.readPos];
            const oldR = this.right[this.readPos];
            this.readPos = (this.readPos + drop) % this.capacity;
            this.available -= drop;
            // Click-free 64-sample crossfade at splice boundary after backlog trim
            const xfade = Math.min(64, this.available);
            for (let k = 0; k < xfade; k++) {
              const idx = (this.readPos + k) % this.capacity;
              const a = (k + 1) / (xfade + 1);
              this.left[idx] = oldL * (1 - a) + this.left[idx] * a;
              this.right[idx] = oldR * (1 - a) + this.right[idx] * a;
            }
          }
        }
        if (this.available + n > this.capacity) {
          const overflow = (this.available + n) - this.capacity;
          this.readPos = (this.readPos + overflow) % this.capacity;
          this.available = Math.max(0, this.available - overflow);
        }
        for (let i = 0; i < n; i++) {
          this.left[this.writePos] = l[i];
          this.right[this.writePos] = r[i];
          this.writePos = (this.writePos + 1) % this.capacity;
        }
        this.available = Math.min(this.capacity, this.available + n);
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out[1] || out[0];
    const n = outL.length;

    // Adaptive jitter cushion: wait until targetPrimeFrames is buffered before playing
    if (this.priming) {
      if (this.available >= this.targetPrimeFrames) {
        this.priming = false;
        this.fadeInRemaining = this.fadeInTotal;
      } else {
        for (let i = 0; i < n; i++) {
          this.lastL *= 0.90;
          this.lastR *= 0.90;
          outL[i] = this.lastL;
          if (outR !== outL) outR[i] = this.lastR;
        }
        return true;
      }
    }

    if (this.available >= n) {
      for (let i = 0; i < n; i++) {
        let l = this.left[this.readPos];
        let r = this.right[this.readPos];
        if (this.fadeInRemaining > 0) {
          const g = (this.fadeInTotal - this.fadeInRemaining + 1) / this.fadeInTotal;
          l *= g;
          r *= g;
          this.fadeInRemaining--;
        }
        outL[i] = l;
        if (outR !== outL) outR[i] = r;
        this.readPos = (this.readPos + 1) % this.capacity;
        this.lastL = l;
        this.lastR = r;
      }
      this.available -= n;
      this.smoothBlocksSinceUnderrun++;
      // Slowly decay underrun boost after ~10s (~3750 blocks @ 48kHz/128) of glitch-free playback
      if (this.underrunBoostMs > 0 && this.smoothBlocksSinceUnderrun >= 3750) {
        this.smoothBlocksSinceUnderrun = 0;
        this.underrunBoostMs = Math.max(0, this.underrunBoostMs - 10);
        this._recomputeThresholds();
      }
    } else {
      // Smooth fade-out on underrun and re-enter priming to rebuild a clean jitter cushion
      let i = 0;
      for (; i < this.available; i++) {
        const l = this.left[this.readPos];
        const r = this.right[this.readPos];
        outL[i] = l;
        if (outR !== outL) outR[i] = r;
        this.readPos = (this.readPos + 1) % this.capacity;
        this.lastL = l;
        this.lastR = r;
      }
      this.available = 0;
      for (; i < n; i++) {
        this.lastL *= 0.90;
        this.lastR *= 0.90;
        outL[i] = this.lastL;
        if (outR !== outL) outR[i] = this.lastR;
      }
      this.priming = true;
      this.smoothBlocksSinceUnderrun = 0;
      if (this.underrunBoostMs < 60) {
        this.underrunBoostMs = Math.min(60, this.underrunBoostMs + 15);
        this._recomputeThresholds();
      }
    }
    return true;
  }
}
registerProcessor('meikova-audio-ring', MeikovaAudioRingProcessor);
`;
      const workletBlobUrl = URL.createObjectURL(new Blob([workletSrc], { type: 'application/javascript' }));
      audioContext.audioWorklet.addModule(workletBlobUrl).then(() => {
        if (!audioContext || audioContext.state === 'closed') return;
        audioWorkletNode = new AudioWorkletNode(audioContext, 'meikova-audio-ring', {
          outputChannelCount: [2]
        });
        audioWorkletNode.connect(audioContext.destination);
        syncAudioWorkletJitterConfig(true);
        if (pendingWorkletChunks.length > 0) {
          const queued = pendingWorkletChunks.splice(0, pendingWorkletChunks.length);
          for (const item of queued) {
            pushFloatAudioToWorklet(item.left, item.right, item.rate);
          }
        }
      }).catch(() => {
        audioWorkletNode = null;
        pendingWorkletChunks.length = 0;
      }).finally(() => {
        try { URL.revokeObjectURL(workletBlobUrl); } catch (_) { }
        audioWorkletLoading = false;
      });
    }
    return audioContext;
  }

  function pushFloatAudioToWorklet(leftF32, rightF32, srcRate = 48000) {
    let l = leftF32;
    let r = (rightF32 && rightF32 !== leftF32) ? rightF32 : new Float32Array(leftF32);
    const dstRate = (audioContext && audioContext.sampleRate) ? audioContext.sampleRate : 48000;
    if (srcRate && dstRate && srcRate !== dstRate) {
      const resampled = resampleStereoLinear(l, r, srcRate, dstRate);
      l = resampled.left;
      r = resampled.right;
    }
    if (audioWorkletNode && audioWorkletNode.port) {
      syncAudioWorkletJitterConfig(false);
      audioWorkletNode.port.postMessage(
        { type: 'pcm_f32', left: l, right: r },
        [l.buffer, r.buffer]
      );
      return true;
    }
    if (audioWorkletLoading) {
      if (pendingWorkletChunks.length >= 16) {
        pendingWorkletChunks.shift();
      }
      pendingWorkletChunks.push({ left: l, right: r, rate: dstRate });
      return true;
    }
    return false;
  }

  function handleMKA1OpusPacket(arrayBuf) {
    if (!isAudioStreaming || typeof AudioDecoder !== 'function' || typeof EncodedAudioChunk !== 'function') return;
    const dv = new DataView(arrayBuf);
    const rawRate = dv.getUint16(4, false) || 48000;
    // RFC 6716 Opus WebCodecs supports only 8/12/16/24/48 kHz
    const rate = (rawRate === 48000 || rawRate === 24000 || rawRate === 16000 || rawRate === 12000 || rawRate === 8000)
      ? rawRate
      : 48000;
    const ch = dv.getUint8(6) >= 2 ? 2 : 1;
    const payload = new Uint8Array(arrayBuf, 7);
    if (!payload.byteLength) return;
    initAudioContext();
    if (!opusAudioDecoder || opusAudioDecoder.state === 'closed' || opusConfiguredRate !== rate || opusConfiguredCh !== ch) {
      if (opusAudioDecoder) {
        try { if (opusAudioDecoder.state !== 'closed') opusAudioDecoder.close(); } catch (_) {}
        opusAudioDecoder = null;
      }
      try {
        const audioEpoch = streamSessionEpoch;
        const dec = new AudioDecoder({
          output: (audioData) => {
            if (audioEpoch !== streamSessionEpoch || dec !== opusAudioDecoder) {
              try { audioData.close(); } catch (_) {}
              return;
            }
            try {
              const frames = audioData.numberOfFrames;
              const decRate = audioData.sampleRate || rate;
              const left = new Float32Array(frames);
              const right = new Float32Array(frames);
              audioData.copyTo(left, { planeIndex: 0, format: 'f32-planar' });
              if (audioData.numberOfChannels > 1) {
                audioData.copyTo(right, { planeIndex: 1, format: 'f32-planar' });
              } else {
                right.set(left);
              }
              pushFloatAudioToWorklet(left, right, decRate);
            } catch (_) {}
            try { audioData.close(); } catch (_) {}
          },
          error: () => {
            if (audioEpoch === streamSessionEpoch && dec === opusAudioDecoder) {
              opusAudioDecoder = null;
              opusConfiguredRate = 0;
              opusConfiguredCh = 0;
            }
          }
        });
        opusAudioDecoder = dec;
        opusConfiguredRate = rate;
        opusConfiguredCh = ch;
        opusDecodeTimestamp = 0;
        dec.configure({ codec: 'opus', sampleRate: rate, numberOfChannels: ch });
      } catch (_) {
        opusAudioDecoder = null;
        opusConfiguredRate = 0;
        opusConfiguredCh = 0;
        return;
      }
    }
    try {
      if (typeof opusAudioDecoder.decodeQueueSize === 'number' && opusAudioDecoder.decodeQueueSize > 12) {
        return;
      }
      opusDecodeTimestamp += 20000;
      opusAudioDecoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: opusDecodeTimestamp, data: payload }));
    } catch (_) {}
  }

  function playPcmAudioChunk(pcm16Bytes, sampleRate = 48000, channels = 2) {
    const ctx = initAudioContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }

    const byteOffset = (pcm16Bytes instanceof ArrayBuffer) ? 0 : (pcm16Bytes.byteOffset || 0);
    const byteLen = pcm16Bytes.byteLength || (pcm16Bytes.buffer ? pcm16Bytes.buffer.byteLength : 0);
    const safeLen = byteLen - (byteLen % 2);
    if (safeLen <= 0) return;
    const buffer = (pcm16Bytes instanceof ArrayBuffer) ? pcm16Bytes : pcm16Bytes.buffer;
    const int16Array = new Int16Array(buffer, byteOffset, safeLen / 2);
    const numFrames = Math.floor(int16Array.length / channels);
    if (numFrames <= 0) return;

    if ((audioWorkletNode && audioWorkletNode.port) || audioWorkletLoading) {
      const left = new Float32Array(numFrames);
      const right = new Float32Array(numFrames);
      for (let i = 0; i < numFrames; i++) {
        left[i] = int16Array[i * channels] / 32768.0;
        right[i] = int16Array[i * channels + (channels > 1 ? 1 : 0)] / 32768.0;
      }
      if (pushFloatAudioToWorklet(left, right, sampleRate)) {
        return;
      }
    }

    const audioBuf = ctx.createBuffer(channels, numFrames, sampleRate);
    for (let ch = 0; ch < channels; ch++) {
      const channelData = audioBuf.getChannelData(ch);
      for (let i = 0; i < numFrames; i++) {
        channelData[i] = int16Array[i * channels + ch] / 32768.0;
      }
    }

    const source = ctx.createBufferSource();
    source.buffer = audioBuf;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    if (nextAudioScheduledTime < now || nextAudioScheduledTime > now + 0.24) {
      nextAudioScheduledTime = now + 0.085;
    }

    source.start(nextAudioScheduledTime);
    nextAudioScheduledTime += audioBuf.duration;
  }

  function toggleAudioStream(enable) {
    if (!isConnected || !ws) {
      showToast(t('toast.connect_before_audio'), 'info');
      return;
    }
    const targetState = (enable !== undefined) ? enable : !isAudioStreaming;

    // Headless / No physical speaker check
    if (targetState && !hostHasAudioOutput) {
      showConfirmModal({
        title: t('audio.no_speaker_title'),
        message: t('audio.no_speaker_desc'),
        confirmText: t('audio.install_btn'),
        cancelText: t('audio.dismiss_btn')
      }).then(confirmed => {
        if (confirmed) {
          showToast(t('toast.installing_vb_audio') || 'Đang cài đặt Loa Ảo trên máy trạm...', 'info');
          ws.send(JSON.stringify({ type: 'install_virtual_audio' }));
        }
      });
      return;
    }

    if (targetState) {
      initAudioContext();
    }
    // Optimistic UI update: instantly toggle deck icon and toast (0ms feedback)
    updateAudioStreamUi(targetState);
    ws.send(JSON.stringify({
      type: 'audio_stream_toggle',
      enabled: targetState
    }));
    saveActivePairSettingsPatch({ audioEnabled: Boolean(targetState) });
  }

  function updateAudioStreamUi(enabled) {
    const prev = isAudioStreaming;
    isAudioStreaming = enabled;
    if (!enabled) {
      pendingWorkletChunks.length = 0;
      if (audioWorkletNode && audioWorkletNode.port) {
        try { audioWorkletNode.port.postMessage({ type: 'reset' }); } catch (_) {}
      }
      if (opusAudioDecoder) {
        try { if (opusAudioDecoder.state !== 'closed') opusAudioDecoder.close(); } catch (_) {}
        opusAudioDecoder = null;
        opusConfiguredRate = 0;
        opusConfiguredCh = 0;
      }
    }
    if (btnToggleAudio) {
      btnToggleAudio.classList.toggle('btn-active', isAudioStreaming);
      audioSvgMuted?.classList.toggle('hidden', isAudioStreaming);
      audioSvgPlaying?.classList.toggle('hidden', !isAudioStreaming);
      btnToggleAudio.title = isAudioStreaming ? t('deck.audio_mute_title') : t('deck.audio_unmute_title');
    }
    if (prev !== enabled) {
      showToast(enabled ? t('toast.audio_started') : t('toast.audio_stopped'), 'info');
    }
  }

  if (btnToggleAudio) {
    btnToggleAudio.addEventListener('click', () => {
      toggleAudioStream();
    });
  }

  // --- VOICE INTERCOM ENGINE (CLIENT MIC -> HOST SPEAKERS) ---
  let isMicStreaming = false;
  let micMediaStream = null;
  let micAudioContext = null;
  let micScriptProcessor = null;

  async function startMicStream() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast(t('toast.mic_not_supported'), 'error');
      return;
    }
    try {
      micMediaStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        }
      });

      // Sample rate: 16000Hz (crystal clear for voice, ~32KB/s)
      micAudioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
      const micSource = micAudioContext.createMediaStreamSource(micMediaStream);

      // ScriptProcessor: 2048 buffer size (~128ms per chunk)
      micScriptProcessor = micAudioContext.createScriptProcessor(2048, 1, 1);
      micScriptProcessor.onaudioprocess = (e) => {
        if (!isMicStreaming || !ws || ws.readyState !== WebSocket.OPEN) return;
        const inputData = e.inputBuffer.getChannelData(0);
        const pcm16 = new Int16Array(inputData.length);
        for (let i = 0; i < inputData.length; i++) {
          const s = Math.max(-1, Math.min(1, inputData[i]));
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }

        // Convert pcm16 to base64
        let binary = '';
        const bytes = new Uint8Array(pcm16.buffer);
        const len = bytes.byteLength;
        for (let i = 0; i < len; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        const b64 = btoa(binary);

        ws.send(JSON.stringify({
          type: 'client_mic_chunk',
          data: b64,
          rate: micAudioContext.sampleRate,
          channels: 1
        }));
      };

      micSource.connect(micScriptProcessor);
      micScriptProcessor.connect(micAudioContext.destination);

      isMicStreaming = true;
      updateMicUi(true);

      ws.send(JSON.stringify({
        type: 'client_mic_toggle',
        enabled: true,
        sample_rate: micAudioContext.sampleRate,
        channels: 1
      }));
      showToast(t('toast.voice_transmitting'), 'success');
    } catch (err) {
      showToast(t('toast.generic_error', { message: err.message }), 'error');
      stopMicStream();
    }
  }

  function stopMicStream() {
    isMicStreaming = false;
    updateMicUi(false);

    if (micScriptProcessor) {
      try { micScriptProcessor.disconnect(); } catch {}
      micScriptProcessor = null;
    }
    if (micMediaStream) {
      try {
        micMediaStream.getTracks().forEach(track => track.stop());
      } catch {}
      micMediaStream = null;
    }
    if (micAudioContext && micAudioContext.state !== 'closed') {
      try { micAudioContext.close(); } catch {}
      micAudioContext = null;
    }

    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'client_mic_toggle',
        enabled: false
      }));
    }
  }

  function toggleMicStream() {
    if (!isConnected || !ws) {
      showToast(t('toast.connect_before_mic'), 'info');
      return;
    }
    if (isMicStreaming) {
      stopMicStream();
      showToast(t('toast.voice_stopped'), 'info');
    } else {
      startMicStream();
    }
  }

  function updateMicUi(enabled) {
    isMicStreaming = enabled;
    if (btnToggleMic) {
      btnToggleMic.classList.toggle('btn-active', isMicStreaming);
      micSvgMuted?.classList.toggle('hidden', isMicStreaming);
      micSvgActive?.classList.toggle('hidden', !isMicStreaming);
      btnToggleMic.title = isMicStreaming ? t('deck.mic_mute_title') : t('deck.mic_unmute_title');
    }
  }

  if (btnToggleMic) {
    btnToggleMic.addEventListener('click', toggleMicStream);
  }

  // --- SEAMLESS 2-WAY BACKGROUND CLIPBOARD SYNC ---
  let lastSyncedClientClipboard = '';

  window.addEventListener('paste', async (e) => {
    if (!isConnected) return;
    const activeEl = document.activeElement;
    const tag = activeEl ? activeEl.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || (activeEl && activeEl.isContentEditable)) return;

    // A. Handle File Explorer internal clipboard paste (Ctrl+V)
    if (currentView === 'files' && explorerClipboard && explorerClipboard.path) {
      e.preventDefault();
      executePasteAction();
      return;
    }

    // B. Check if user is pasting an IMAGE
    let imageItem = null;
    if (e.clipboardData?.items) {
      for (let i = 0; i < e.clipboardData.items.length; i++) {
        const it = e.clipboardData.items[i];
        if (it.type.startsWith('image/')) {
          imageItem = it.getAsFile();
          break;
        }
      }
    }
    if (!imageItem && e.clipboardData?.files?.length === 1 && e.clipboardData.files[0].type.startsWith('image/')) {
      imageItem = e.clipboardData.files[0];
    }

    if (imageItem && currentView === 'remote' && ws && ws.readyState === WebSocket.OPEN) {
      e.preventDefault();
      showToast(t('toast.pasting_image'), 'info');
      const reader = new FileReader();
      reader.onload = () => {
        const b64 = reader.result.split(',')[1];
        ws.send(JSON.stringify({
          type: 'clipboard_sync_image',
          data: b64,
          mime: imageItem.type,
          auto_paste: true
        }));
      };
      reader.readAsDataURL(imageItem);
      return;
    }

    // C. Handle regular file paste onto Remote Desktop screen or File Explorer
    if (e.clipboardData && e.clipboardData.files && e.clipboardData.files.length > 0) {
      e.preventDefault();
      const files = await getFilesFromDataTransfer(e.clipboardData);
      if (files.length > 0) {
        if (currentView === 'remote') {
          showToast(t('toast.transferring_files_desktop', { count: files.length }), 'info');
          files.forEach(f => uploadFileToHost(f, 'desktop'));
        } else if (currentView === 'files') {
          showToast(t('toast.pasting_files_cur_dir', { count: files.length }), 'info');
          files.forEach(f => uploadFileToHost(f, remoteCurrentPath));
        }
      }
      return;
    }

    // D. Handle text clipboard paste to remote screen (Instant auto-paste on host)
    if (currentView !== 'remote') return;
    e.preventDefault();
    const pastedText = e.clipboardData?.getData('text');
    if (pastedText && ws && ws.readyState === WebSocket.OPEN) {
      lastSyncedClientClipboard = pastedText;
      ws.send(JSON.stringify({
        type: 'clipboard_sync',
        text: pastedText,
        auto_paste: true
      }));
    }
  });


  // --- Universal Multi-Type Clipboard Synchronization Engine ---
  let currentClipboardImageData = null;

  function handleIncomingClipboardImage(b64Data, mime) {
    if (!b64Data) return;
    mime = mime || 'image/png';
    currentClipboardImageData = { data: b64Data, mime };

    const container = document.getElementById('shelfClipImageContainer');
    const preview = document.getElementById('shelfClipImagePreview');
    const meta = document.getElementById('shelfClipImageMeta');
    if (container && preview) {
      preview.src = `data:${mime};base64,${b64Data}`;
      container.classList.remove('hidden');
      const approxKb = Math.round((b64Data.length * 0.75) / 1024);
      if (meta) meta.textContent = `${(mime.split('/')[1] || 'IMAGE').toUpperCase()} • ${approxKb} KB`;
    }

    try {
      const byteCharacters = atob(b64Data);
      const byteNumbers = new Array(byteCharacters.length);
      for (let i = 0; i < byteCharacters.length; i++) {
        byteNumbers[i] = byteCharacters.charCodeAt(i);
      }
      const byteArray = new Uint8Array(byteNumbers);
      const blob = new Blob([byteArray], { type: mime });
      if (navigator.clipboard && window.ClipboardItem) {
        navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]).catch(() => {});
      }
    } catch (e) {
      console.warn('Clipboard image parse error:', e);
    }
  }

  function handleIncomingClipboardFiles(files) {
    if (!Array.isArray(files) || files.length === 0) return;
    const names = files.map(p => p.split(/[\\/]/).pop()).slice(0, 3).join(', ');
    const more = files.length > 3 ? ` (+${files.length - 3})` : '';
    // Silenced high-frequency file clipboard toast
  }

  const btnDownloadClipImage = document.getElementById('btnDownloadClipImage');
  if (btnDownloadClipImage) {
    btnDownloadClipImage.addEventListener('click', () => {
      if (!currentClipboardImageData) return;
      const a = document.createElement('a');
      a.href = `data:${currentClipboardImageData.mime};base64,${currentClipboardImageData.data}`;
      const ext = currentClipboardImageData.mime.includes('jpeg') ? 'jpg' : 'png';
      a.download = `remote_clip_${Date.now()}.${ext}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    });
  }

  // Client Copy Event: Sync local copy to host immediately
  window.addEventListener('copy', async () => {
    if (!isConnected || ws?.readyState !== WebSocket.OPEN) return;
    try {
      if (navigator.clipboard) {
        setTimeout(async () => {
          if (navigator.clipboard.read) {
            try {
              const items = await navigator.clipboard.read();
              for (const it of items) {
                for (const type of it.types) {
                  if (type.startsWith('image/')) {
                    const blob = await it.getType(type);
                    const reader = new FileReader();
                    reader.onload = () => {
                      const b64 = reader.result.split(',')[1];
                      ws.send(JSON.stringify({
                        type: 'clipboard_sync_image',
                        data: b64,
                        mime: type,
                        auto_paste: false
                      }));
                    };
                    reader.readAsDataURL(blob);
                    return;
                  }
                }
              }
            } catch {}
          }
          if (navigator.clipboard.readText) {
            const text = await navigator.clipboard.readText();
            if (text && text !== lastSyncedClientClipboard && ws && ws.readyState === WebSocket.OPEN) {
              lastSyncedClientClipboard = text;
              ws.send(JSON.stringify({
                type: 'clipboard_sync',
                text: text
              }));
            }
          }
        }, 50);
      }
    } catch {}
  });

  window.addEventListener('focus', async () => {
    if (!isConnected || currentView !== 'remote') return;
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const text = await navigator.clipboard.readText();
        if (text && text !== lastSyncedClientClipboard && ws && ws.readyState === WebSocket.OPEN) {
          lastSyncedClientClipboard = text;
          ws.send(JSON.stringify({
            type: 'clipboard_sync',
            text: text
          }));
        }
      }
    } catch {}
  });

  // --- KEYBOARD CAPTURE (PREVENT LEAKS INTO TEXT INPUTS & FULL VIETNAMESE SUPPORT) ---
  window.addEventListener('keydown', (e) => {
    if (!isRemoteInputReady() || currentView !== 'remote') return;

    // Do NOT capture keys when user is typing into an input field or textarea
    const activeEl = document.activeElement;
    const tag = activeEl ? activeEl.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (activeEl && activeEl.isContentEditable)) {
      return;
    }

    // Avoid double paste / race condition on Ctrl+V:
    // Let browser paste event capture client clipboard, sync to host, and trigger remote paste!
    if ((e.ctrlKey || e.metaKey) && (e.code === 'KeyV' || e.key === 'v' || e.key === 'V')) {
      return;
    }

    // Guard against duplicate raw keys during OS IME composition (macOS Telex, Windows IME, Linux IBus/Fcitx)
    if (e.isComposing || e.keyCode === 229) {
      return;
    }

    // Intercept printable Unicode diacritics & synthetic IME/Unikey replacement keys:
    if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key && e.key.length === 1) {
      const charCode = e.key.charCodeAt(0);
      const isUnicodeDiacritic = charCode > 127;
      const isSyntheticIME = (!e.code || e.code === 'Unidentified' || e.code === 'Process');
      if (isUnicodeDiacritic || isSyntheticIME) {
        markInteractiveInputSent();
        sendFastControl({
          type: 'text_input',
          text: e.key
        });
        return;
      }
    }

    // Remote Workstation Lock interception:
    // 1) Windows reserves physical Win+L at kernel level for the local PC; provide OS-safe Ctrl+Alt+Shift+L
    //    (without clashing with IDE Ctrl+Alt+L formatting) to lock ONLY the remote Host cleanly.
    // 2) On macOS/Linux/ChromeOS or virtual input where Meta+L reaches DOM, route to LockWorkStation via system_hotkey
    //    instead of raw SendInput(0x5B+0x4C) which Windows Host ignores.
    const isDomMetaHeld = e.metaKey || pressedRemoteVks.has('MetaLeft') || pressedRemoteVks.has('MetaRight');
    const isDomMetaLock = isDomMetaHeld && !e.ctrlKey && !e.altKey && e.code === 'KeyL';
    const isSafeRemoteLock = e.ctrlKey && e.altKey && e.shiftKey && !e.metaKey && e.code === 'KeyL';
    if (isDomMetaLock || isSafeRemoteLock) {
      e.preventDefault();
      e.stopPropagation();
      releaseAllHeldRemoteInputs(true);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'system_hotkey', combo: 'lock' }));
        showToast(t('toast.combo_sent', { combo: t('deck.combo_lock') || 'Lock Workstation' }), 'info', 2000);
      }
      return;
    }

    const vk = JS_TO_VK[e.code] || 0;
    if (vk > 0) {
      // Intercept browser shortcuts (Ctrl+S/F/R/P/A/C/X/Z/Y/K/L/H/D/U, Space, Arrows, F1-F12, Tab, Backspace, Alt)
      // so every shortcut acts directly on the remote machine instead of hijacking the local browser tab!
      e.preventDefault();
      markInteractiveInputSent();
      pressedRemoteVks.set(e.code || String(vk), vk);
      sendFastControl({
        type: 'key_down',
        code: e.code,
        vk: vk,
        is_extended: EXTENDED_KEY_CODES.has(e.code)
      });
    }
  });

  window.addEventListener('keyup', (e) => {
    if (!isRemoteInputReady() || currentView !== 'remote') return;

    const activeEl = document.activeElement;
    const tag = activeEl ? activeEl.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (activeEl && activeEl.isContentEditable)) {
      return;
    }

    if (e.isComposing || e.keyCode === 229) {
      return;
    }

    // Skip synthetic/Unicode characters already handled via text_input
    if (!e.ctrlKey && !e.altKey && !e.metaKey && e.key && e.key.length === 1) {
      if (e.key.charCodeAt(0) > 127 || !e.code || e.code === 'Unidentified' || e.code === 'Process') {
        return;
      }
    }

    const vk = JS_TO_VK[e.code] || 0;
    if (vk > 0) {
      e.preventDefault();
      pressedRemoteVks.delete(e.code || String(vk));
      sendFastControl({
        type: 'key_up',
        code: e.code,
        vk: vk,
        is_extended: EXTENDED_KEY_CODES.has(e.code)
      });
    }
  });

  // Capture IME composition completion (MacOS Telex, Windows IME, Android Gboard)
  window.addEventListener('compositionend', (e) => {
    if (!isRemoteInputReady() || currentView !== 'remote') return;
    const activeEl = document.activeElement;
    const tag = activeEl ? activeEl.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || (activeEl && activeEl.isContentEditable)) {
      return;
    }
    if (e.data) {
      markInteractiveInputSent();
      sendFastControl({ type: 'text_input', text: e.data });
    }
  });

  // Hotkey Buttons on Deck & Mobile Quick Keys Bar
  document.querySelectorAll('[data-hotkey]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!isConnected) return;
      const key = btn.dataset.hotkey;
      if (key === 'win') {
        sendKeySequence([0x5B]);
      } else if (key === 'taskmgr' || key === 'cad') {
        // Ctrl+Alt+Del for Windows unlock / Task Manager
        sendHotKeyCombo([0x11, 0x12, 0x2E]);
        showToast(t('toast.cad_sent'), 'info', 1200);
      } else if (key === 'alttab') {
        sendHotKeyCombo([0x12, 0x09]); // Alt+Tab
      } else if (key === 'esc') {
        sendKeySequence([0x1B]);
      } else if (key === 'tab') {
        sendKeySequence([0x09]);
      } else if (key === 'space') {
        sendKeySequence([0x20]);
      } else if (key === 'enter') {
        sendKeySequence([0x0D]);
      } else if (key === 'backspace') {
        sendKeySequence([0x08]);
      }
    });
  });

  function sendKeySequence(vks) {
    const seqEpoch = streamSessionEpoch;
    vks.forEach(vk => {
      sendFastControl({ type: 'key_down', vk });
      setTimeout(() => {
        if (seqEpoch === streamSessionEpoch && isConnected) {
          sendFastControl({ type: 'key_up', vk });
        }
      }, 50);
    });
  }

  function sendHotKeyCombo(vks) {
    const seqEpoch = streamSessionEpoch;
    vks.forEach(vk => sendFastControl({ type: 'key_down', vk }));
    setTimeout(() => {
      if (seqEpoch === streamSessionEpoch && isConnected) {
        [...vks].reverse().forEach(vk => sendFastControl({ type: 'key_up', vk }));
      }
    }, 100);
  }

  // --- MOBILE KEYBOARD CONTROLLER & BRIDGE ---
  function updateKeyboardMenuUI() {
    const isPhoneActive = (document.activeElement === mobileVirtualInput);
    const isOskActive = (oskOverlay && !oskOverlay.classList.contains('hidden'));

    if (checkPhoneKeyboard) {
      checkPhoneKeyboard.classList.toggle('hidden', !isPhoneActive);
    }
    if (checkVirtualOSK) {
      checkVirtualOSK.classList.toggle('hidden', !isOskActive);
    }
    if (btnOptPhoneKeyboard) {
      btnOptPhoneKeyboard.classList.toggle('active', isPhoneActive);
    }
    if (btnOptVirtualOSK) {
      btnOptVirtualOSK.classList.toggle('active', isOskActive);
    }
    if (btnMobileKeyboard) {
      btnMobileKeyboard.classList.toggle('btn-active', isPhoneActive || isOskActive);
    }
    if (btnToggleOSK) {
      btnToggleOSK.classList.toggle('btn-active', isOskActive);
    }
  }

  function openMobileSoftKeyboard() {
    if (!mobileVirtualInput) return;
    mobileVirtualInput.value = '';
    mobileVirtualInput.focus({ preventScroll: true });
    updateKeyboardMenuUI();
  }

  function closeMobileSoftKeyboard() {
    if (!mobileVirtualInput) return;
    mobileVirtualInput.blur();
    updateKeyboardMenuUI();
  }

  if (btnMobileKeyboard && keyboardMenuDropdown) {
    btnMobileKeyboard.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpening = keyboardMenuDropdown.classList.contains('hidden');
      closeAllDeckDropdowns(isOpening ? keyboardMenuDropdown : null);
      keyboardMenuDropdown.classList.toggle('hidden', !isOpening);
      updateKeyboardMenuUI();
      if (isOpening) {
        positionDeckDropdown(btnMobileKeyboard, keyboardMenuDropdown);
      }
    });

    btnOptPhoneKeyboard?.addEventListener('click', (e) => {
      e.stopPropagation();
      localStorage.setItem('meikova_keyboard_pref', 'phone');
      keyboardMenuDropdown.classList.add('hidden');
      if (oskOverlay && !oskOverlay.classList.contains('hidden')) {
        oskOverlay.classList.add('hidden');
        btnToggleOSK?.classList.remove('btn-active');
      }
      if (document.activeElement === mobileVirtualInput) {
        closeMobileSoftKeyboard();
        // soft keyboard closed
      } else {
        openMobileSoftKeyboard();
        // soft keyboard opened
      }
      updateKeyboardMenuUI();
    });

    btnOptVirtualOSK?.addEventListener('click', (e) => {
      e.stopPropagation();
      localStorage.setItem('meikova_keyboard_pref', 'osk');
      keyboardMenuDropdown.classList.add('hidden');
      if (mobileVirtualInput && document.activeElement === mobileVirtualInput) {
        closeMobileSoftKeyboard();
      }
      if (oskOverlay) {
        const isHidden = oskOverlay.classList.contains('hidden');
        oskOverlay.classList.toggle('hidden', !isHidden);
        btnToggleOSK?.classList.toggle('btn-active', isHidden);
        if (isHidden) {
          // osk opened
        } else {
          // osk closed
        }
      }
      updateKeyboardMenuUI();
    });
  }

  if (btnCloseOSK) {
    btnCloseOSK.addEventListener('click', (e) => {
      e.stopPropagation();
      if (oskOverlay) oskOverlay.classList.add('hidden');
      btnToggleOSK?.classList.remove('btn-active');
      updateKeyboardMenuUI();
      // osk closed
    });
  }

  if (mobileVirtualInput) {
    let isVirtualComposing = false;

    mobileVirtualInput.addEventListener('focus', () => {
      updateKeyboardMenuUI();
    });

    mobileVirtualInput.addEventListener('blur', () => {
      updateKeyboardMenuUI();
    });

    mobileVirtualInput.addEventListener('compositionstart', () => {
      isVirtualComposing = true;
    });

    mobileVirtualInput.addEventListener('compositionend', (e) => {
      isVirtualComposing = false;
      const text = e.data || mobileVirtualInput.value;
      if (text && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'text_input', text }));
      }
      mobileVirtualInput.value = '';
    });

    mobileVirtualInput.addEventListener('input', (e) => {
      if (isVirtualComposing || e.isComposing) return;
      const text = mobileVirtualInput.value;
      if (text && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'text_input', text }));
        mobileVirtualInput.value = '';
      }
    });

    mobileVirtualInput.addEventListener('keydown', (e) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (e.key === 'Backspace' || e.keyCode === 8) {
        e.preventDefault();
        sendKeySequence([0x08]);
      } else if (e.key === 'Enter' || e.keyCode === 13) {
        e.preventDefault();
        sendKeySequence([0x0D]);
      } else if (e.key === 'Tab' || e.keyCode === 9) {
        e.preventDefault();
        sendKeySequence([0x09]);
      } else if (e.key === 'Escape' || e.keyCode === 27) {
        e.preventDefault();
        sendKeySequence([0x1B]);
      }
    });
  }

  // --- MOBILE QUICK KEYS STRIP CONTROLS ---
  if (btnMobileQuickKeysToggle && mobileQuickKeysBar) {
    btnMobileQuickKeysToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = mobileQuickKeysBar.classList.toggle('hidden');
      btnMobileQuickKeysToggle.classList.toggle('active', !isHidden);
    });
  }

  if (btnCloseQuickKeys && mobileQuickKeysBar) {
    btnCloseQuickKeys.addEventListener('click', (e) => {
      e.stopPropagation();
      mobileQuickKeysBar.classList.add('hidden');
      if (btnMobileQuickKeysToggle) btnMobileQuickKeysToggle.classList.remove('active');
    });
  }

  // --- MOBILE IMMERSIVE QUICK EXIT BUTTON ---
  if (btnMobileImmersiveExit) {
    btnMobileImmersiveExit.addEventListener('click', (e) => {
      e.stopPropagation();
      if (isConnected || isAutoReconnecting) {
        isUserInitiatedDisconnect = true;
        disconnect();
      } else {
        switchView(authToken ? 'dashboard' : 'landing', true);
      }
    });
  }

  // --- MOBILE DEDICATED RIGHT-CLICK BUTTON ---
  if (btnMobileRightClick) {
    btnMobileRightClick.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'mouse_down', button: 2 }));
      setTimeout(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'mouse_up', button: 2 }));
        }
      }, 40);
      showToast(t('toast.right_click'), 'info', 1000);
    });
  }

  // --- MOBILE TOUCH MODE TOGGLE (Direct Tap vs Virtual Mouse Trackpad) ---
  if (btnMobileTouchMode && touchModeLabel) {
    btnMobileTouchMode.addEventListener('click', (e) => {
      e.stopPropagation();
      mobileTouchMode = (mobileTouchMode === 'direct') ? 'trackpad' : 'direct';
      touchModeLabel.textContent = (mobileTouchMode === 'direct') ? (t('deck.touch_direct') || 'Touch') : (t('deck.touch_trackpad') || 'Mouse');
      btnMobileTouchMode.classList.toggle('active', mobileTouchMode === 'trackpad');
      showToast(mobileTouchMode === 'direct' ? t('toast.touch_direct') : t('toast.touch_trackpad'), 'info', 1500);
    });
  }

  // --- DECK DISPLAY MODES (BOTTOM FLOAT / TOP PINNED / TOP UNPINNED) ---
  let currentDeckMode = localStorage.getItem('meikova_deck_mode') || 'bottom-float';
  let deckPeekTimer = null;

  function applyDeckMode(mode) {
    if (!['bottom-float', 'top-pinned', 'top-unpinned'].includes(mode)) {
      mode = 'bottom-float';
    }
    currentDeckMode = mode;
    localStorage.setItem('meikova_deck_mode', mode);

    // Reset modifier classes
    floatingDeck.classList.remove('deck--bottom', 'deck--top-pinned', 'deck--top-unpinned', 'deck--peek');
    remoteSection.classList.remove('deck-at-top', 'deck-pinned-top');

    // Update menu items
    if (checkModeBottom) checkModeBottom.classList.toggle('hidden', mode !== 'bottom-float');
    if (checkModeTopPinned) checkModeTopPinned.classList.toggle('hidden', mode !== 'top-pinned');
    if (checkModeTopUnpinned) checkModeTopUnpinned.classList.toggle('hidden', mode !== 'top-unpinned');

    document.querySelectorAll('.deck-mode-item').forEach(el => {
      el.classList.toggle('active', el.dataset.deckMode === mode);
    });

    // Keep #btnDeckPinQuick permanently hidden since Deck Position menu already provides Pin & Auto-Hide
    if (btnDeckPinQuick) {
      btnDeckPinQuick.classList.add('hidden');
    }

    if (mode === 'bottom-float') {
      floatingDeck.classList.add('deck--bottom');
      if (deckIconBottom) deckIconBottom.classList.remove('hidden');
      if (deckIconTopPinned) deckIconTopPinned.classList.add('hidden');
      if (deckIconTopUnpinned) deckIconTopUnpinned.classList.add('hidden');
      if (deckTopTrigger) deckTopTrigger.classList.add('hidden');
    } else if (mode === 'top-pinned') {
      floatingDeck.classList.add('deck--top-pinned');
      remoteSection.classList.add('deck-at-top', 'deck-pinned-top');
      if (deckIconBottom) deckIconBottom.classList.add('hidden');
      if (deckIconTopPinned) deckIconTopPinned.classList.remove('hidden');
      if (deckIconTopUnpinned) deckIconTopUnpinned.classList.add('hidden');
      if (deckTopTrigger) deckTopTrigger.classList.add('hidden');
    } else if (mode === 'top-unpinned') {
      floatingDeck.classList.add('deck--top-unpinned');
      remoteSection.classList.add('deck-at-top');
      if (deckIconBottom) deckIconBottom.classList.add('hidden');
      if (deckIconTopPinned) deckIconTopPinned.classList.add('hidden');
      if (deckIconTopUnpinned) deckIconTopUnpinned.classList.remove('hidden');
      if (deckTopTrigger) deckTopTrigger.classList.remove('hidden');
    }

    fitCanvasToViewport();
    for (const item of DECK_DROPDOWNS) {
      const d = item.getDropdown();
      const b = item.getBtn();
      if (d && !d.classList.contains('hidden') && b) {
        positionDeckDropdown(b, d);
      }
    }
  }

  // Toggle Deck Mode Popover
  if (btnDeckDisplayMode) {
    btnDeckDisplayMode.addEventListener('click', (e) => {
      e.stopPropagation();
      if (deckModeDropdown) {
        const isOpening = deckModeDropdown.classList.contains('hidden');
        closeAllDeckDropdowns(isOpening ? deckModeDropdown : null);
        deckModeDropdown.classList.toggle('hidden', !isOpening);
        btnDeckDisplayMode.classList.toggle('btn-active', isOpening);
        if (isOpening) {
          positionDeckDropdown(btnDeckDisplayMode, deckModeDropdown);
        }
      }
    });
  }

  // Quick Pin/Unpin Toggle Shortcut Button
  if (btnDeckPinQuick) {
    btnDeckPinQuick.addEventListener('click', (e) => {
      e.stopPropagation();
      if (currentDeckMode === 'top-pinned') {
        applyDeckMode('top-unpinned');
        showToast(t('deck.mode_top_unpinned'), 'info');
      } else {
        applyDeckMode('top-pinned');
        showToast(t('deck.mode_top_pinned'), 'info');
      }
    });
  }

  // Mode Selection in Dropdown
  document.querySelectorAll('[data-deck-mode]').forEach(item => {
    item.addEventListener('click', () => {
      const mode = item.dataset.deckMode;
      applyDeckMode(mode);
      if (deckModeDropdown) {
        deckModeDropdown.classList.add('hidden');
      }
      const i18nKey = mode === 'bottom-float' ? 'deck.mode_bottom_float' : `deck.mode_${mode.replace('-', '_')}`;
      const label = t(i18nKey) || mode;
      showToast(label, 'info');
    });
  });

  // Top Edge Reveal (Hover Peek) for Unpinned Mode
  function triggerDeckPeek() {
    if (currentDeckMode !== 'top-unpinned') return;
    clearTimeout(deckPeekTimer);
    floatingDeck.classList.add('deck--peek');
  }

  function releaseDeckPeek() {
    if (currentDeckMode !== 'top-unpinned') return;
    clearTimeout(deckPeekTimer);
    deckPeekTimer = setTimeout(() => {
      if (!floatingDeck.matches(':hover') && !(deckModeDropdown && !deckModeDropdown.classList.contains('hidden')) && !(powerMenuDropdown && !powerMenuDropdown.classList.contains('hidden')) && !(qualityMenuDropdown && !qualityMenuDropdown.classList.contains('hidden'))) {
        floatingDeck.classList.remove('deck--peek');
      }
    }, 450);
  }

  if (deckTopTrigger) {
    deckTopTrigger.addEventListener('mouseenter', triggerDeckPeek);
    deckTopTrigger.addEventListener('mouseleave', releaseDeckPeek);
    deckTopTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      if (floatingDeck.classList.contains('deck--peek')) {
        floatingDeck.classList.remove('deck--peek');
      } else {
        triggerDeckPeek();
      }
    });
    // Touch support for iPad / iOS / Mobile
    deckTopTrigger.addEventListener('touchstart', (e) => {
      e.stopPropagation();
      floatingDeck.classList.toggle('deck--peek');
    }, { passive: true });
  }

  // Auto-hide corner HUD pills cleanly whenever cursor approaches anywhere near their bounding box
  function isCursorNearCornerReadout(el, clientX, clientY) {
    if (!el || el.style.display === 'none') return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const padX = 44;
    const padTop = 48;
    const padBottom = 32;
    return (
      clientX >= rect.left - padX &&
      clientX <= rect.right + padX &&
      clientY >= rect.top - padTop &&
      clientY <= rect.bottom + padBottom
    );
  }

  function clearCornerReadoutFade() {
    document.getElementById('ro-tl')?.classList.remove('readout--corner-fade');
    document.getElementById('ro-tr')?.classList.remove('readout--corner-fade');
  }

  function updateCornerReadoutFade(clientX, clientY) {
    const isRemoteActive = document.body.classList.contains('remote-active');
    if ((!isRemoteActive && currentView !== 'remote' && currentView !== 'terminal' && currentView !== 'files' && currentView !== 'tasks') || document.pointerLockElement) {
      clearCornerReadoutFade();
      return;
    }
    const roTlEl = document.getElementById('ro-tl');
    const roTrEl = document.getElementById('ro-tr');
    if (roTlEl) {
      roTlEl.classList.toggle('readout--corner-fade', isCursorNearCornerReadout(roTlEl, clientX, clientY));
    }
    if (roTrEl) {
      roTrEl.classList.toggle('readout--corner-fade', isCursorNearCornerReadout(roTrEl, clientX, clientY));
    }
  }

  // Reveal deck only when cursor touches the center top notch (never block top window bars!)
  remoteSection.addEventListener('mousemove', (e) => {
    if (currentView !== 'remote') return;
    const stageRect = remoteSection.getBoundingClientRect();
    const relY = e.clientY - stageRect.top;
    if (currentDeckMode === 'top-unpinned' && isConnected) {
      const centerDist = Math.abs(e.clientX - (stageRect.left + stageRect.width * 0.5));
      if (relY >= 0 && relY <= 8 && centerDist <= 64) {
        triggerDeckPeek();
      }
    }
  });

  window.addEventListener('mousemove', (e) => {
    updateCornerReadoutFade(e.clientX, e.clientY);
  }, { capture: true, passive: true });
  document.addEventListener('mouseleave', clearCornerReadoutFade);
  window.addEventListener('blur', clearCornerReadoutFade);

  floatingDeck.addEventListener('mouseenter', () => {
    if (currentDeckMode === 'top-unpinned') {
      clearTimeout(deckPeekTimer);
      floatingDeck.classList.add('deck--peek');
    }
  });

  floatingDeck.addEventListener('mouseleave', () => {
    if (currentDeckMode === 'top-unpinned') {
      releaseDeckPeek();
    }
  });


  // --- PROTOCOL MATRIX & NEGOTIATION LOGIC ---
  function updateProtocolUI(matrix) {
    if (!matrix) return;

    // 1. Remote Desktop (RDP 3389 / In-Browser Direct Stream)
    if (matrix.remote && matrix.remote.rdp) {
      const rdp = matrix.remote.rdp;
      if (rdp.available) {
        if (protoBadgeRdp) {
          protoBadgeRdp.className = 'proto-status-pill ready';
          protoBadgeRdp.textContent = t('proto.status_rdp_ready');
        }
        if (protoDescRdp) {
          protoDescRdp.textContent = rdp.details || t('proto.desc_rdp_ready');
        }
        if (btnDownloadRdp) btnDownloadRdp.style.display = 'inline-flex';
      } else {
        if (protoBadgeRdp) {
          protoBadgeRdp.className = 'proto-status-pill ready';
          protoBadgeRdp.textContent = t('proto.status_rdp_web');
        }
        if (protoDescRdp) {
          protoDescRdp.textContent = t('proto.desc_rdp_web');
        }
        if (btnDownloadRdp) btnDownloadRdp.style.display = 'inline-flex';
      }
    }

    // 2. Terminal (SSH 22 / In-Browser PTY Shell)
    if (matrix.terminal && matrix.terminal.ssh) {
      const ssh = matrix.terminal.ssh;
      if (ssh.available) {
        if (protoBadgeSsh) {
          protoBadgeSsh.className = 'proto-status-pill ready';
          protoBadgeSsh.textContent = t('proto.status_ssh_ready');
        }
        if (protoDescSsh) {
          protoDescSsh.textContent = ssh.details || t('proto.desc_ssh_ready');
        }
        if (btnCopySshCmd) btnCopySshCmd.style.display = 'inline-flex';
      } else {
        if (protoBadgeSsh) {
          protoBadgeSsh.className = 'proto-status-pill ready';
          protoBadgeSsh.textContent = t('proto.status_ssh_web');
        }
        if (protoDescSsh) {
          protoDescSsh.textContent = t('proto.desc_ssh_web');
        }
        if (btnCopySshCmd) btnCopySshCmd.style.display = 'none';
      }
    }

    // 3. File Transfer (SFTP 22 / FTP 21 / In-Browser File Explorer)
    if (matrix.file) {
      const sftp = matrix.file.sftp;
      const ftp = matrix.file.ftp;
      const fileAvail = (sftp && sftp.available) || (ftp && ftp.available);
      if (fileAvail) {
        if (protoBadgeFile) {
          protoBadgeFile.className = 'proto-status-pill ready';
          protoBadgeFile.textContent = sftp && sftp.available ? t('proto.status_sftp_ready') : t('proto.status_ftp_ready');
        }
        if (protoDescFile) {
          protoDescFile.textContent = sftp && sftp.available ? t('proto.desc_sftp_ready') : t('proto.desc_ftp_ready');
        }
      } else {
        if (protoBadgeFile) {
          protoBadgeFile.className = 'proto-status-pill ready';
          protoBadgeFile.textContent = t('proto.status_sftp_web');
        }
        if (protoDescFile) {
          protoDescFile.textContent = t('proto.desc_sftp_web');
        }
      }
    }

    // Update capsule button badge
    if (protocolCurrentLabel && btnProtocolMenu) {
      if (protocolRoutingMode === 'bypass') {
        protocolCurrentLabel.textContent = 'BYPASS';
        btnProtocolMenu.className = 'deck__btn deck__btn--protocol bypass-active';
      } else if (protocolRoutingMode === 'native' || (protocolRoutingMode === 'auto' && matrix.remote && matrix.remote.rdp && matrix.remote.rdp.available)) {
        protocolCurrentLabel.textContent = 'RDP';
        btnProtocolMenu.className = 'deck__btn deck__btn--protocol native-active';
      } else {
        protocolCurrentLabel.textContent = 'RDP';
        btnProtocolMenu.className = 'deck__btn deck__btn--protocol native-active';
      }
    }
  }

  // Toggle Protocol Popover Menu
  if (btnProtocolMenu) {
    btnProtocolMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      if (protocolMenuDropdown) {
        const isOpening = protocolMenuDropdown.classList.contains('hidden');
        closeAllDeckDropdowns(isOpening ? protocolMenuDropdown : null);
        protocolMenuDropdown.classList.toggle('hidden', !isOpening);
        btnProtocolMenu.classList.toggle('btn-active', isOpening);
        if (isOpening) {
          positionDeckDropdown(btnProtocolMenu, protocolMenuDropdown);
        }
      }
    });
  }

  // Refresh Protocols Button
  if (btnRefreshProtocols) {
    btnRefreshProtocols.addEventListener('click', (e) => {
      e.stopPropagation();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'probe_protocols' }));
        showToast(t('toast.rescanning_protocols'), 'info');
      } else {
        showToast(t('toast.not_connected'), 'info');
      }
    });
  }

  // Direct In-Browser Protocol Execution Buttons (Zero External Software Required)
  const btnDirectProtoRdp = document.getElementById('btnDirectProtoRdp');
  const btnDirectProtoSsh = document.getElementById('btnDirectProtoSsh');
  const btnDirectProtoSftp = document.getElementById('btnDirectProtoSftp');

  btnDirectProtoRdp?.addEventListener('click', (e) => {
    e.stopPropagation();
    protocolMenuDropdown?.classList.add('hidden');
    btnProtocolMenu?.classList.remove('btn-active');
    if (!isConnected) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    setRoutingMode('native');
    switchView('remote', true);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'request_keyframe' }));
      if (currentProtocolMatrix?.remote?.rdp?.available) {
        ws.send(JSON.stringify({
          type: 'tunnel_open',
          tunnel_id: 'proto_rdp_3389',
          protocol: 'rdp',
          port: currentProtocolMatrix.remote.rdp.port || 3389
        }));
      }
    }
    recordClientAudit('PROTOCOL_DIRECT_LAUNCH', { protocol: 'RDP_STREAM', mode: 'in_browser' });
    showToast(t('toast.proto_direct_rdp_active'), 'success');
  });

  btnDirectProtoSsh?.addEventListener('click', (e) => {
    e.stopPropagation();
    protocolMenuDropdown?.classList.add('hidden');
    btnProtocolMenu?.classList.remove('btn-active');
    if (!isConnected) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    switchView('terminal', true);
    if (ws && ws.readyState === WebSocket.OPEN && currentProtocolMatrix?.terminal?.ssh?.available) {
      ws.send(JSON.stringify({
        type: 'tunnel_open',
        tunnel_id: 'proto_ssh_22',
        protocol: 'ssh',
        port: currentProtocolMatrix.terminal.ssh.port || 22
      }));
    }
    setTimeout(() => {
      const termInp = document.getElementById('terminalInput');
      if (termInp) termInp.focus();
    }, 60);
    recordClientAudit('PROTOCOL_DIRECT_LAUNCH', { protocol: 'SSH_PTY_TERMINAL', mode: 'in_browser' });
    showToast(t('toast.proto_direct_ssh_active'), 'success');
  });

  btnDirectProtoSftp?.addEventListener('click', (e) => {
    e.stopPropagation();
    protocolMenuDropdown?.classList.add('hidden');
    btnProtocolMenu?.classList.remove('btn-active');
    if (!isConnected) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    switchView('files', true);
    if (typeof requestBrowsePath === 'function') {
      requestBrowsePath(remoteCurrentPath || '');
    }
    if (ws && ws.readyState === WebSocket.OPEN && currentProtocolMatrix?.file?.sftp?.available) {
      ws.send(JSON.stringify({
        type: 'tunnel_open',
        tunnel_id: 'proto_sftp_22',
        protocol: 'sftp',
        port: currentProtocolMatrix.file.sftp.port || 22
      }));
    }
    recordClientAudit('PROTOCOL_DIRECT_LAUNCH', { protocol: 'SFTP_FILE_EXPLORER', mode: 'in_browser' });
    showToast(t('toast.proto_direct_sftp_active'), 'success');
  });

  // Download .RDP Button
  if (btnDownloadRdp) {
    btnDownloadRdp.addEventListener('click', async (e) => {
      e.stopPropagation();
      const roomId = currentRoom || (typeof currentRoomId !== 'undefined' ? currentRoomId : null) || 'Workstation';
      const rdpPort = (currentProtocolMatrix && currentProtocolMatrix.remote && currentProtocolMatrix.remote.rdp && currentProtocolMatrix.remote.rdp.port) || 3389;
      const rdpUrl = `/api/session/${encodeURIComponent(roomId)}/rdp-config?port=${rdpPort}&host=127.0.0.1`;
      try {
        const resp = await fetch(rdpUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = `Meikova-${roomId}.rdp`;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          URL.revokeObjectURL(blobUrl);
          a.remove();
        }, 300);
        showToast(t('toast.rdp_downloaded'), 'success');
      } catch (err) {
        const a = document.createElement('a');
        a.href = rdpUrl;
        a.download = `Meikova-${roomId}.rdp`;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => a.remove(), 300);
        showToast(t('toast.rdp_downloaded'), 'success');
      }
    });
  }

// Copy SSH Command Button
  if (btnCopySshCmd) {
    btnCopySshCmd.addEventListener('click', (e) => {
      e.stopPropagation();
      const sshCmd = 'ssh -p 22 127.0.0.1';
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(sshCmd).then(() => {
          showToast(t('deck.proto_copied') || 'Đã sao chép lệnh SSH vào bộ nhớ tạm!', 'success');
        });
      } else {
        showToast(sshCmd, 'info');
      }
    });
  }

  // Routing Mode Pills
  const setRoutingMode = (mode) => {
    protocolRoutingMode = mode;
    [protoModeAuto, protoModeBypass, protoModeNative].forEach(pill => {
      if (pill) {
        pill.classList.toggle('active', pill.dataset.mode === mode);
      }
    });
    if (currentProtocolMatrix) {
      updateProtocolUI(currentProtocolMatrix);
    }
    const modeLabels = {
      auto: t('proto.mode_auto_label'),
      bypass: t('proto.mode_bypass_label'),
      native: t('proto.mode_native_label')
    };
    showToast(t('toast.mode_switched', { mode: modeLabels[mode] || mode }), 'info');
  };

  if (protoModeAuto) protoModeAuto.addEventListener('click', () => setRoutingMode('auto'));
  if (protoModeBypass) protoModeBypass.addEventListener('click', () => setRoutingMode('bypass'));
  if (protoModeNative) protoModeNative.addEventListener('click', () => setRoutingMode('native'));

  // --- POWER ACTIONS MENU ---
  btnPowerMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    if (powerMenuDropdown) {
      const isOpening = powerMenuDropdown.classList.contains('hidden');
      closeAllDeckDropdowns(isOpening ? powerMenuDropdown : null);
      powerMenuDropdown.classList.toggle('hidden', !isOpening);
      btnPowerMenu.classList.toggle('btn-active', isOpening);
      if (isOpening) {
        positionDeckDropdown(btnPowerMenu, powerMenuDropdown);
      }
    }
  });


  // --- Dynamic Screen Resolution & Virtual Hardware Handlers ---
  function mapResolutionToTierTag(w, h, explicitLabel) {
    if (explicitLabel) {
      const norm = String(explicitLabel).trim().toUpperCase();
      if (norm === 'GỐC' || norm === 'NATIVE' || norm.includes('GỐC') || norm.includes('NATIVE')) return (typeof t === 'function' ? t('deck.res_native') : null) || 'GỐC';
      if (norm === '1080P') return 'FHD';
      if (norm === '720P') return 'HD';
      if (norm === '900P') return 'HD+';
      if (norm === '1440P') return '2K';
      if (norm === '2160P') return '4K';
      return explicitLabel;
    }
    if (!w && !h) return (typeof t === 'function' ? t('deck.res_native') : null) || 'GỐC';
    if (w >= 3840 || h >= 2160) return '4K';
    if (w >= 3440 && h >= 1440) return 'UW2K';
    if (w >= 2560 && h >= 1440) return '2K';
    if (w >= 2560 && h <= 1080) return '21:9';
    if (h === 1080 || w === 1920) return 'FHD';
    if (h === 900 || w === 1600) return 'HD+';
    if (h === 768 || h === 720 || w === 1366 || w === 1280) return 'HD';
    if (h <= 576) return 'SD';
    return 'FHD';
  }

  function updateResolutionUi(w, h, label) {
    const isNative = isNativeResolutionSelected || (w === 0 && h === 0) || label === 'GỐC' || label === 'NATIVE' || String(label).toUpperCase().includes('GỐC') || String(label).toUpperCase().includes('NATIVE');
    if (resolutionCurrentLabel) {
      resolutionCurrentLabel.textContent = isNative ? (t('deck.res_native') || 'GỐC') : mapResolutionToTierTag(w, h, label);
    }
    document.querySelectorAll('#resolutionMenuList .quality-menu-item').forEach(btn => {
      const bw = parseInt(btn.dataset.resW, 10);
      const bh = parseInt(btn.dataset.resH, 10);
      const isMatch = isNative ? (bw === 0 && bh === 0) : (bw === w && bh === h);
      btn.classList.toggle('active', isMatch);
      const check = btn.querySelector('.quality-check');
      if (check) {
        check.classList.toggle('hidden', !isMatch);
      }
    });
  }

  if (btnMonitorMenu) {
    btnMonitorMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      if (monitorMenuDropdown) {
        if (monitorMenuList && monitorMenuList.children.length === 0) {
          populateMonitors([
            { id: 1, name: (typeof t === 'function' && t('deck.monitor_primary')) ? t('deck.monitor_primary') : 'Màn hình chính', width: 1920, height: 1080 }
          ], 0);
        }
        const isOpening = monitorMenuDropdown.classList.contains('hidden');
        closeAllDeckDropdowns(isOpening ? monitorMenuDropdown : null);
        monitorMenuDropdown.classList.toggle('hidden', !isOpening);
        btnMonitorMenu.classList.toggle('btn-active', isOpening);
        if (isOpening) {
          positionDeckDropdown(btnMonitorMenu, monitorMenuDropdown);
        }
      }
    });
  }

  if (btnResolutionMenu) {
    btnResolutionMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      if (resolutionMenuDropdown) {
        const isOpening = resolutionMenuDropdown.classList.contains('hidden');
        closeAllDeckDropdowns(isOpening ? resolutionMenuDropdown : null);
        resolutionMenuDropdown.classList.toggle('hidden', !isOpening);
        btnResolutionMenu.classList.toggle('btn-active', isOpening);
        if (isOpening) {
          positionDeckDropdown(btnResolutionMenu, resolutionMenuDropdown);
        }
      }
    });
  }

  document.querySelectorAll('#resolutionMenuList .quality-menu-item').forEach(btn => {
    btn.addEventListener('click', () => {
      if (isResolutionSwitching) return; // ponytail: debounce rapid resolution clicks
      const w = parseInt(btn.dataset.resW, 10);
      const h = parseInt(btn.dataset.resH, 10);
      const badgeEl = btn.querySelector('.quality-item-badge');
      const rawLabel = (badgeEl && badgeEl.textContent ? badgeEl.textContent.trim() : '') || btn.dataset.resLabel || '';
      const label = mapResolutionToTierTag(w, h, rawLabel);
      isNativeResolutionSelected = (w === 0 && h === 0);
      userSelectedResolutionLabel = isNativeResolutionSelected ? 'GỐC' : label;
      if (!isConnected || !ws) {
        showToast(t('toast.not_connected'), 'info');
        return;
      }
      ws.send(JSON.stringify({
        type: 'set_screen_resolution',
        width: w,
        height: h
      }));
      saveActivePairSettingsPatch({
        resolutionWidth: w,
        resolutionHeight: h,
        resolutionLabel: userSelectedResolutionLabel
      });
      isResolutionSwitching = true;
      if (resolutionSwitchTimeout) clearTimeout(resolutionSwitchTimeout);
      resolutionSwitchTimeout = setTimeout(() => { isResolutionSwitching = false; resolutionSwitchTimeout = null; }, 1800);
      resolutionMenuDropdown?.classList.add('hidden');
      btnResolutionMenu?.classList.remove('btn-active');
      updateResolutionUi(w, h, label);
      showToast(t('toast.resolution_switching', { res: `${w}x${h}` }), 'info');
    });
  });

  if (btnInstallVDisplay) {
    btnInstallVDisplay.addEventListener('click', () => {
      if (!isConnected || !ws) {
        showToast(t('toast.not_connected'), 'info');
        return;
      }
      showToast(t('toast.installing_virtual_display'), 'info');
      ws.send(JSON.stringify({ type: 'install_virtual_display' }));
    });
  }

  if (btnInstallVAudio) {
    btnInstallVAudio.addEventListener('click', () => {
      if (!isConnected || !ws) {
        showToast(t('toast.not_connected'), 'info');
        return;
      }
      showToast(t('toast.installing_vb_audio'), 'info');
      ws.send(JSON.stringify({ type: 'install_virtual_audio' }));
    });
  }

  document.addEventListener('click', (e) => {
    const isInsideAnyDropdown = DECK_DROPDOWNS.some(item => {
      const d = item.getDropdown();
      const b = item.getBtn();
      return (d && d.contains(e.target)) || (b && b.contains(e.target));
    });
    if (!isInsideAnyDropdown) {
      closeAllDeckDropdowns();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAllDeckDropdowns();
    }
  });

  document.querySelectorAll('[data-power]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const act = btn.dataset.power;
      powerMenuDropdown.classList.add('hidden');
      if (!isConnected) {
        showToast(t('toast.not_connected'), 'info');
        return;
      }
      if (act === 'lock') {
        const confirmed = await showConfirmModal({
          title: t('power.lock_title'),
          message: t('power.lock_msg'),
          confirmText: t('power.lock_btn'),
          cancelText: t('dialog.btn_cancel') || 'Hủy'
        });
        if (confirmed) {
          ws.send(JSON.stringify({ type: 'power_action', action: 'lock' }));
        }
      } else if (act === 'sleep') {
        if (!hostIsAdmin) {
          showToast(t('toast.requires_admin_power') || t('toast.requires_admin'), 'warning');
          return;
        }
        const confirmed = await showConfirmModal({
          title: t('power.sleep_title'),
          message: t('power.sleep_msg'),
          confirmText: t('power.sleep_btn'),
          cancelText: t('dialog.btn_cancel') || 'Hủy'
        });
        if (confirmed) {
          ws.send(JSON.stringify({ type: 'power_action', action: 'sleep' }));
        }
      } else if (act === 'shutdown') {
        if (!hostIsAdmin) {
          showToast(t('toast.requires_admin_power') || t('toast.requires_admin'), 'warning');
          return;
        }
        const confirmed = await showConfirmModal({
          title: t('power.shutdown_title'),
          message: t('power.shutdown_msg'),
          confirmText: t('power.shutdown_btn'),
          cancelText: t('dialog.btn_cancel') || 'Hủy',
          danger: true
        });
        if (confirmed) {
          ws.send(JSON.stringify({ type: 'power_action', action: 'shutdown' }));
        }
      } else if (act === 'restart') {
        if (!hostIsAdmin) {
          showToast(t('toast.requires_admin_power') || t('toast.requires_admin'), 'warning');
          return;
        }
        const confirmed = await showConfirmModal({
          title: t('power.restart_title'),
          message: t('deck.power_restart_confirm') || 'Khởi động lại máy trạm sẽ ngắt phiên làm việc tạm thời. Hệ thống sẽ tự động kết nối lại khi máy online. Bạn có chắc chắn?',
          confirmText: t('power.restart_btn'),
          cancelText: t('dialog.btn_cancel') || 'Hủy',
          danger: true
        });
        if (confirmed) {
          isAwaitingRemoteRestart = true;
          restartReconnectRoom = currentRoom;
          restartReconnectPin = currentPin;
          restartReconnectRelay = lastSessionRelay || defaultWsUrl;
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'power_action', action: 'restart' }));
          }
          showToast(t('toast.reboot_sent'), 'warning', 5000);
        }
      }
    });
  });

  // --- ON-SCREEN KEYBOARD (OSK) ---
  let oskShift = false;
  let oskCtrl = false;
  let oskAlt = false;

  btnToggleOSK?.addEventListener('click', () => {
    if (oskOverlay) {
      oskOverlay.classList.toggle('hidden');
      btnToggleOSK?.classList.toggle('btn-active', !oskOverlay.classList.contains('hidden'));
    }
    updateKeyboardMenuUI();
  });

  oskOverlay?.addEventListener('click', (e) => {
    const keyBtn = e.target.closest('.osk-key');
    if (!keyBtn || !isConnected) return;
    const key = keyBtn.dataset.key;

    if (key === 'ShiftLeft' || key === 'ShiftRight') {
      oskShift = !oskShift;
      oskOverlay.querySelectorAll('[data-key="ShiftLeft"], [data-key="ShiftRight"]').forEach(b => b.classList.toggle('active', oskShift));
      return;
    }
    if (key === 'ControlLeft' || key === 'ControlRight') {
      oskCtrl = !oskCtrl;
      oskOverlay.querySelectorAll('[data-key="ControlLeft"], [data-key="ControlRight"]').forEach(b => b.classList.toggle('active', oskCtrl));
      return;
    }
    if (key === 'AltLeft' || key === 'AltRight') {
      oskAlt = !oskAlt;
      oskOverlay.querySelectorAll('[data-key="AltLeft"], [data-key="AltRight"]').forEach(b => b.classList.toggle('active', oskAlt));
      return;
    }
    if (key === 'CapsLock') {
      sendKeySequence([0x14]);
      keyBtn.classList.toggle('active');
      return;
    }

    const vk = JS_TO_VK[key] || 0;
    if (vk > 0) {
      const combo = [];
      if (oskCtrl) combo.push(0x11);
      if (oskAlt) combo.push(0x12);
      if (oskShift) combo.push(0x10);
      combo.push(vk);

      if (combo.length > 1) {
        sendHotKeyCombo(combo);
      } else {
        sendKeySequence([vk]);
      }

      if (oskShift) {
        oskShift = false;
        oskOverlay.querySelectorAll('[data-key="ShiftLeft"], [data-key="ShiftRight"]').forEach(b => b.classList.remove('active'));
      }
      if (oskCtrl) {
        oskCtrl = false;
        oskOverlay.querySelectorAll('[data-key="ControlLeft"], [data-key="ControlRight"]').forEach(b => b.classList.remove('active'));
      }
      if (oskAlt) {
        oskAlt = false;
        oskOverlay.querySelectorAll('[data-key="AltLeft"], [data-key="AltRight"]').forEach(b => b.classList.remove('active'));
      }
    }
  });

  // --- VIEW 4: REMOTE REAL-TIME TERMINAL (POWERSHELL) ---
  let terminalHistory = [];
  let terminalHistoryIndex = -1;
  let currentTerminalPrompt = 'PS > ';
  let lastDispatchedTerminalCmd = null;

  function updateTerminalStatusBadge() {
    if (!terminalStatusBadge) return;
    if (isConnected) {
      terminalStatusBadge.textContent = t('terminal.badge_connected');
      terminalStatusBadge.className = 'terminal-badge terminal-badge--online mono-font';
    } else {
      terminalStatusBadge.textContent = t('terminal.badge_disconnected');
      terminalStatusBadge.className = 'terminal-badge mono-font';
    }
  }

  // Click anywhere on terminal screen to focus input
  terminalScreen.addEventListener('click', () => {
    terminalCmdInput?.focus();
  });

  // Mirror typing in realtime to visual prompt row
  terminalCmdInput.addEventListener('input', () => {
    terminalInputEcho.textContent = terminalCmdInput.value;
    terminalScreen.scrollTop = terminalScreen.scrollHeight;
  });

  // Handle Enter, History navigation, Ctrl+L, Tab
  terminalCmdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const rawCmd = terminalCmdInput.value;
      const cmd = rawCmd.trim();

      // Echo command once with the active working directory prompt
      terminalOutput.textContent += `${currentTerminalPrompt}${rawCmd}\n`;
      terminalScreen.scrollTop = terminalScreen.scrollHeight;
      lastDispatchedTerminalCmd = cmd;
      terminalCmdInput.value = '';
      terminalInputEcho.textContent = '';

      if (!cmd) {
        if (isConnected && ws) {
          ws.send(JSON.stringify({ type: 'terminal_input', command: '\n' }));
        }
        return;
      }

      // Add to command history
      terminalHistory.push(cmd);
      terminalHistoryIndex = terminalHistory.length;

      // Handle client-side clear
      if (cmd.toLowerCase() === 'cls' || cmd.toLowerCase() === 'clear') {
        terminalOutput.textContent = '';
      }

      if (!isConnected) {
        handleTerminalOutput('[MeikovaRelay] Chưa kết nối máy trạm. Vui lòng kết nối thiết bị từ bảng điều khiển trước.\n\n');
        showToast(t('toast.connect_before_terminal'), 'info');
        return;
      }

      ws.send(JSON.stringify({
        type: 'terminal_input',
        command: cmd + '\n'
      }));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (terminalHistory.length > 0) {
        if (terminalHistoryIndex > 0) {
          terminalHistoryIndex--;
        } else {
          terminalHistoryIndex = 0;
        }
        terminalCmdInput.value = terminalHistory[terminalHistoryIndex] || '';
        terminalInputEcho.textContent = terminalCmdInput.value;
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (terminalHistoryIndex < terminalHistory.length - 1) {
        terminalHistoryIndex++;
        terminalCmdInput.value = terminalHistory[terminalHistoryIndex] || '';
        terminalInputEcho.textContent = terminalCmdInput.value;
      } else {
        terminalHistoryIndex = terminalHistory.length;
        terminalCmdInput.value = '';
        terminalInputEcho.textContent = '';
      }
    } else if (e.ctrlKey && e.key.toLowerCase() === 'l') {
      e.preventDefault();
      terminalOutput.textContent = '';
    } else if (e.ctrlKey && e.key.toLowerCase() === 'c' && !terminalCmdInput.value) {
      const sel = window.getSelection ? window.getSelection().toString() : '';
      if (!sel && isConnected && ws && ws.readyState === WebSocket.OPEN) {
        e.preventDefault();
        ws.send(JSON.stringify({ type: 'terminal_input', command: '\x03' }));
        terminalOutput.textContent += '^C\n';
        terminalScreen.scrollTop = terminalScreen.scrollHeight;
      }
    }
  });

  function syncTerminalDimensions() {
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN || !terminalScreen || terminalSection?.classList.contains('hidden')) return;
    const rect = terminalScreen.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const cols = Math.max(40, Math.min(240, Math.floor((rect.width - 24) / 8.2)));
    const rows = Math.max(12, Math.min(80, Math.floor((rect.height - 24) / 18)));
    ws.send(JSON.stringify({ type: 'terminal_resize', cols, rows }));
  }
  window.addEventListener('resize', syncTerminalDimensions);
  document.getElementById('btnTermCtrlC')?.addEventListener('click', () => {
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.connect_before_terminal'), 'info');
      return;
    }
    ws.send(JSON.stringify({ type: 'terminal_input', command: '\x03' }));
    terminalOutput.textContent += '^C\n';
    terminalScreen.scrollTop = terminalScreen.scrollHeight;
    showToast(t('toast.ctrl_c_sent') || 'Đã gửi Ctrl+C (SIGINT)', 'info', 1800);
  });

  btnClearTerminal.addEventListener('click', () => {
    terminalOutput.textContent = '';
    terminalCmdInput.value = '';
    terminalInputEcho.textContent = '';
    terminalCmdInput.focus();
  });

  function handleTerminalOutput(text) {
    if (!text) return;
    let cleaned = String(text);

    // Extract dynamic working directory prompt markers (__MKV_CWD__<path>) emitted by TerminalManager
    if (cleaned.includes('__MKV_CWD__')) {
      const lines = cleaned.split(/\r?\n/);
      const kept = [];
      for (const ln of lines) {
        if (ln.includes('__MKV_CWD__')) {
          const idx = ln.indexOf('__MKV_CWD__');
          const before = ln.slice(0, idx);
          const cwdPath = ln.slice(idx + 11).trim();
          if (cwdPath) {
            currentTerminalPrompt = `PS ${cwdPath}> `;
            const prefixEl = document.querySelector('.terminal-prompt-prefix');
            if (prefixEl) prefixEl.textContent = currentTerminalPrompt;
          }
          if (before.trim()) kept.push(before);
        } else {
          kept.push(ln);
        }
      }
      cleaned = kept.join('\n');
    }

    // Deduplicate if an older Host subprocess echoed "PS C:\path> <cmd>" right after the user submitted <cmd>
    if (lastDispatchedTerminalCmd) {
      const lines = cleaned.split(/(\r?\n)/);
      const outParts = [];
      for (let i = 0; i < lines.length; i++) {
        const part = lines[i];
        const trimmed = part.trim();
        const psMatch = /^(?:PS(?:\s+[^>]*)?>|[A-Za-z]:\\[^>]*>)\s*(.*)$/i.exec(trimmed);
        if (psMatch) {
          const promptPrefix = trimmed.slice(0, trimmed.indexOf('>') + 1) + ' ';
          currentTerminalPrompt = promptPrefix;
          const prefixEl = document.querySelector('.terminal-prompt-prefix');
          if (prefixEl) prefixEl.textContent = currentTerminalPrompt;
          const echoedCmd = (psMatch[1] || '').trim();
          if (echoedCmd === lastDispatchedTerminalCmd || !echoedCmd) {
            if (echoedCmd === lastDispatchedTerminalCmd) lastDispatchedTerminalCmd = null;
            if (i + 1 < lines.length && /^\r?\n$/.test(lines[i + 1])) i++;
            continue;
          }
        } else if (trimmed === lastDispatchedTerminalCmd) {
          lastDispatchedTerminalCmd = null;
          if (i + 1 < lines.length && /^\r?\n$/.test(lines[i + 1])) i++;
          continue;
        }
        outParts.push(part);
      }
      cleaned = outParts.join('');
    }

    if (cleaned) {
      terminalOutput.textContent += cleaned;
      terminalScreen.scrollTop = terminalScreen.scrollHeight;
    }
  }

  // --- VIEW 5: TASK MANAGER & DIAGNOSTICS ---
  btnRefreshTasks.addEventListener('click', () => {
    if (!isConnected) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    requestTelemetryAndTasks();
  });

  function requestTelemetryAndTasks() {
    if (!isConnected || !ws) return;
    ws.send(JSON.stringify({ type: 'telemetry_request' }));
    ws.send(JSON.stringify({ type: 'process_list_request' }));
  }

  function handleTelemetryData(stats) {
    if (!stats) return;
    // RAM
    if (stats.ram) {
      ramValue.textContent = `${stats.ram.used_gb} / ${stats.ram.total_gb} GB`;
      ramGaugeBar.style.width = `${stats.ram.percent}%`;
      ramSub.textContent = t('tasks.ram_sub_fmt', { percent: stats.ram.percent, free: stats.ram.free_gb });
    }
    // Disk C:
    if (stats.disks && stats.disks.length > 0) {
      const diskC = stats.disks[0];
      diskCValue.textContent = `${diskC.used_gb} / ${diskC.total_gb} GB`;
      diskCGaugeBar.style.width = `${diskC.percent}%`;
      diskCSub.textContent = t('tasks.disk_sub_fmt', { percent: diskC.percent, free: diskC.free_gb });
    }
  }

  function handleProcessList(processes) {
    currentProcessList = processes;
    renderProcessTable();
  }

  processSearchInput.addEventListener('input', () => {
    renderProcessTable();
  });

  function renderProcessTable() {
    const term = processSearchInput.value.toLowerCase().trim();
    const filtered = currentProcessList.filter(p => {
      return p.name.toLowerCase().includes(term) || String(p.pid).includes(term);
    });

    if (filtered.length === 0) {
      processTableBody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--text-faint); padding: 20px;">${t('tasks.search_no_results')}</td></tr>`;
      return;
    }

    const countBadge = document.getElementById('procCountBadge');
    if (countBadge) countBadge.textContent = String(filtered.length);
    const killLabel = t('tasks.btn_kill');
    processTableBody.innerHTML = filtered.map(p => `
      <tr>
        <td style="color: var(--accent);">${p.pid}</td>
        <td><strong>${escapeHtml(p.name)}</strong></td>
        <td>${p.memory_mb} MB</td>
        <td>
          <button class="btn-kill-proc" data-pid="${p.pid}" data-name="${escapeHtml(p.name)}">${killLabel}</button>
        </td>
      </tr>
    `).join('');

    processTableBody.querySelectorAll('.btn-kill-proc').forEach(btn => {
      btn.addEventListener('click', async () => {
        const pid = parseInt(btn.dataset.pid, 10);
        const name = btn.dataset.name || 'process';
        const confirmed = await showConfirmModal({
          title: t('tasks.kill_title'),
          message: t('tasks.kill_confirm', { name, pid }),
          confirmText: t('tasks.kill_btn'),
          cancelText: t('dialog.btn_cancel') || 'Hủy',
          danger: true
        });
        if (confirmed) {
          ws.send(JSON.stringify({
            type: 'process_kill_request',
            pid: pid
          }));
        }
      });
    });
  }

  // --- SIDE SHELF: FILE EXPLORER & CLIPBOARD ---
  btnOpenShelf.addEventListener('click', () => {
    shelfDrawer.classList.add('open');
    if (isConnected) requestBrowsePath(remoteCurrentPath);
  });
  btnCloseShelf.addEventListener('click', () => shelfDrawer.classList.remove('open'));

  shelfTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    shelfTabs.querySelectorAll('button').forEach(b => b.classList.remove('on'));
    btn.classList.add('on');
    placeIndicator(shelfTabs);

    const tab = btn.dataset.shelfTab;
    shelfFilesTab.classList.toggle('hidden', tab !== 'files');
    shelfClipboardTab.classList.toggle('hidden', tab !== 'clipboard');
      if (tab === 'clipboard' && isConnected && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'clipboard_pull' }));
      }
    shelfChatTab.classList.toggle('hidden', tab !== 'chat');
    if (tab === 'chat') {
      const chatUnreadDot = document.getElementById('chatUnreadDot');
      const tabChatUnreadDot = document.getElementById('tabChatUnreadDot');
      if (chatUnreadDot) chatUnreadDot.classList.add('hidden');
      if (tabChatUnreadDot) tabChatUnreadDot.classList.add('hidden');
      chatMessageInput?.focus();
    }
  });

  // Dedicated Floating Deck Chat Button Listener
  const btnViewerChat = document.getElementById('btnViewerChat');
  if (btnViewerChat) {
    btnViewerChat.addEventListener('click', () => {
      const chatUnreadDot = document.getElementById('chatUnreadDot');
      const tabChatUnreadDot = document.getElementById('tabChatUnreadDot');
      if (chatUnreadDot) chatUnreadDot.classList.add('hidden');
      if (tabChatUnreadDot) tabChatUnreadDot.classList.add('hidden');

      const isOpen = shelfDrawer.classList.contains('open');
      const isChatTabActive = !shelfChatTab.classList.contains('hidden');

      if (isOpen && isChatTabActive) {
        shelfDrawer.classList.remove('open');
      } else {
        shelfDrawer.classList.add('open');
        shelfTabs.querySelectorAll('button').forEach(b => {
          const isChat = b.dataset.shelfTab === 'chat';
          b.classList.toggle('on', isChat);
        });
        placeIndicator(shelfTabs);
        shelfFilesTab.classList.add('hidden');
        shelfClipboardTab.classList.add('hidden');
        shelfChatTab.classList.remove('hidden');
        chatMessageInput?.focus();
      }
    });
  }

  // --- LIVE CHAT WITH HOST USER (MEIKOVA AMBIENT UI) ---
  function playChatNotificationSound() {
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(784, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(1046.5, ctx.currentTime + 0.08);
      gain.gain.setValueAtTime(0.12, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.35);
      setTimeout(() => { try { ctx.close(); } catch {} }, 400);
    } catch {}
  }

  // Quick Chips click handler
  document.querySelectorAll('#shelfChatTab .chat-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const text = chip.dataset.quickMsg;
      if (text && chatMessageInput) {
        chatMessageInput.value = text;
        chatInputForm?.dispatchEvent(new Event('submit', { cancelable: true }));
      }
    });
  });

  // Clear chat history
  const btnClearChatHistory = document.getElementById('btnClearChatHistory');
  btnClearChatHistory?.addEventListener('click', () => {
    if (!chatHistory) return;
    chatHistory.innerHTML = `
      <div class="chat-welcome-banner">
        <div class="chat-welcome-icon">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
        </div>
        <div class="chat-welcome-title">${t('shelf.chat_cleared_title')}</div>
      </div>
    `;
  });

  chatInputForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!isConnected) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    const msg = chatMessageInput.value.trim();
    if (!msg) return;
    const senderName = currentUser ? currentUser.username : 'Kỹ thuật viên';
    appendChatMessage('Bạn', msg, true);
    ws.send(JSON.stringify({
      type: 'chat_message',
      sender: senderName,
      message: msg
    }));
    chatMessageInput.value = '';
  });

  function appendChatMessage(sender, text, isLocal = false) {
    if (!chatHistory) return;
    const welcome = chatHistory.querySelector('.chat-welcome-banner');
    if (welcome && chatHistory.children.length <= 1) {
      welcome.remove();
    }

    const timeStr = new Date().toLocaleTimeString('vi-VN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    const row = document.createElement('div');
    row.className = `chat-bubble-row ${isLocal ? 'local' : 'remote'}`;

    const headerHtml = `
      <div class="chat-bubble-header">
        ${isLocal 
          ? `<span class="mono-font">${timeStr}</span>` 
          : `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
             <span style="font-weight: 600;">${escapeHtml(sender)}</span>
             <span class="mono-font" style="color: var(--text-faint); margin-left: 4px;">${timeStr}</span>`
        }
      </div>
    `;

    const metaHtml = isLocal ? `
      <div class="chat-bubble-meta">
        <span>${t('shelf.chat_sent_status')}</span>
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>
      </div>
    ` : '';

    row.innerHTML = `
      ${headerHtml}
      <div class="chat-bubble">
        ${escapeHtml(text)}
        ${metaHtml}
      </div>
    `;

    chatHistory.appendChild(row);
    chatHistory.scrollTop = chatHistory.scrollHeight;
  }


  // ------------------------------------------------------------------ ADVANCED UTILITIES IMPLEMENTATION
  // 1. Privacy Curtain Toggle (Optimistic UI: 0ms)
  function updateCurtainUi(active) {
    isCurtainActive = active;
    if (btnToggleCurtain) {
      btnToggleCurtain.classList.toggle('is-curtain-active', isCurtainActive);
      btnToggleCurtain.classList.toggle('btn-active', isCurtainActive);
    }
    curtainSvgOff?.classList.toggle('hidden', isCurtainActive);
    curtainSvgOn?.classList.toggle('hidden', !isCurtainActive);
    if (typeof updateToolsMenuState === 'function') updateToolsMenuState();
  }

  btnToggleCurtain?.addEventListener('click', () => {
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    const nextState = !isCurtainActive;
    updateCurtainUi(nextState);
    showToast(nextState ? t('toast.curtain_enabled') : t('toast.curtain_disabled'), nextState ? 'warning' : 'success');
    ws.send(JSON.stringify({
      type: 'toggle_privacy_curtain',
      enabled: nextState
    }));
  });

  // 2. Live Whiteboard Engine
  function toggleWhiteboard(forceState) {
    isWhiteboardActive = (typeof forceState === 'boolean') ? forceState : !isWhiteboardActive;
    btnToggleWhiteboard?.classList.toggle('btn-active', isWhiteboardActive);
    if (isWhiteboardActive) {
      if (whiteboardCanvas && remoteCanvas) {
        whiteboardCanvas.width = hostResolution.width || remoteCanvas.width || 1920;
        whiteboardCanvas.height = hostResolution.height || remoteCanvas.height || 1080;
        whiteboardCanvas.style.width = remoteCanvas.style.width;
        whiteboardCanvas.style.height = remoteCanvas.style.height;
      }
      whiteboardCanvas?.classList.remove('hidden');
      whiteboardCanvas?.classList.add('is-active');
      whiteboardToolbar?.classList.remove('hidden');
      redrawWhiteboard();
      if (wbLaserFade && !wbAnimFrameId) {
        startWbFadeLoop();
      }
    } else {
      whiteboardCanvas?.classList.add('hidden');
      whiteboardCanvas?.classList.remove('is-active');
      whiteboardToolbar?.classList.add('hidden');
      if (wbAnimFrameId) {
        cancelAnimationFrame(wbAnimFrameId);
        wbAnimFrameId = null;
      }
    }
  }

  function clearWhiteboard() {
    wbStrokes = [];
    if (wbCtx && whiteboardCanvas) {
      wbCtx.clearRect(0, 0, whiteboardCanvas.width, whiteboardCanvas.height);
    }
  }

  function drawWbArrow(ctx, fromX, fromY, toX, toY, headLength = 16) {
    const angle = Math.atan2(toY - fromY, toX - fromX);
    ctx.beginPath();
    ctx.moveTo(fromX, fromY);
    ctx.lineTo(toX, toY);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(toX, toY);
    ctx.lineTo(toX - headLength * Math.cos(angle - Math.PI / 6), toY - headLength * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(toX - headLength * Math.cos(angle + Math.PI / 6), toY - headLength * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  }

  function redrawWhiteboard() {
    if (!wbCtx || !whiteboardCanvas) return;
    wbCtx.clearRect(0, 0, whiteboardCanvas.width, whiteboardCanvas.height);
    const now = Date.now();

    for (let i = wbStrokes.length - 1; i >= 0; i--) {
      const s = wbStrokes[i];
      if (s.fadeUntil && now >= s.fadeUntil) {
        wbStrokes.splice(i, 1);
      }
    }

    for (const stroke of wbStrokes) {
      wbCtx.save();
      let alpha = 1.0;
      if (stroke.fadeUntil) {
        const remaining = stroke.fadeUntil - now;
        alpha = Math.max(0, Math.min(1.0, remaining / 5000));
      }

      if (stroke.tool === 'highlighter') {
        wbCtx.globalAlpha = 0.35 * alpha;
        wbCtx.strokeStyle = stroke.color;
        wbCtx.lineWidth = 18;
        wbCtx.lineCap = 'square';
        wbCtx.lineJoin = 'round';
      } else if (stroke.tool === 'eraser') {
        wbCtx.globalCompositeOperation = 'destination-out';
        wbCtx.lineWidth = 32;
        wbCtx.lineCap = 'round';
        wbCtx.lineJoin = 'round';
      } else if (stroke.tool === 'arrow') {
        wbCtx.globalAlpha = alpha;
        wbCtx.strokeStyle = stroke.color;
        wbCtx.fillStyle = stroke.color;
        wbCtx.lineWidth = 4;
        wbCtx.lineCap = 'round';
        wbCtx.lineJoin = 'round';
      } else {
        wbCtx.globalAlpha = alpha;
        wbCtx.strokeStyle = stroke.color;
        wbCtx.lineWidth = 4;
        wbCtx.lineCap = 'round';
        wbCtx.lineJoin = 'round';
      }

      if (stroke.tool === 'arrow') {
        drawWbArrow(wbCtx, stroke.start.x, stroke.start.y, stroke.end.x, stroke.end.y, 16);
      } else if (stroke.points && stroke.points.length > 1) {
        wbCtx.beginPath();
        wbCtx.moveTo(stroke.points[0].x, stroke.points[0].y);
        for (let p = 1; p < stroke.points.length; p++) {
          wbCtx.lineTo(stroke.points[p].x, stroke.points[p].y);
        }
        wbCtx.stroke();
      } else if (stroke.points && stroke.points.length === 1) {
        wbCtx.beginPath();
        wbCtx.arc(stroke.points[0].x, stroke.points[0].y, (stroke.tool === 'highlighter' ? 9 : 2), 0, Math.PI * 2);
        wbCtx.fillStyle = stroke.color;
        wbCtx.fill();
      }
      wbCtx.restore();
    }
  }

  function startWbFadeLoop() {
    function step() {
      if (!isWhiteboardActive) return;
      if (wbLaserFade || wbStrokes.some(s => s.fadeUntil)) {
        redrawWhiteboard();
        wbAnimFrameId = requestAnimationFrame(step);
      } else {
        wbAnimFrameId = null;
      }
    }
    wbAnimFrameId = requestAnimationFrame(step);
  }

  btnToggleWhiteboard?.addEventListener('click', () => toggleWhiteboard());

  whiteboardToolbar?.querySelectorAll('[data-wb-tool]').forEach(btn => {
    btn.addEventListener('click', () => {
      whiteboardToolbar.querySelectorAll('[data-wb-tool]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      wbCurrentTool = btn.getAttribute('data-wb-tool') || 'pen';
    });
  });

  whiteboardToolbar?.querySelectorAll('[data-wb-color]').forEach(btn => {
    btn.addEventListener('click', () => {
      whiteboardToolbar.querySelectorAll('[data-wb-color]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      wbCurrentColor = btn.getAttribute('data-wb-color') || '#06B6D4';
    });
  });

  btnWbLaserFade?.addEventListener('click', () => {
    wbLaserFade = !wbLaserFade;
    btnWbLaserFade.classList.toggle('active', wbLaserFade);
    showToast(wbLaserFade ? t('toast.laser_fade_on') : t('toast.laser_fade_off'), 'info');
    if (wbLaserFade && !wbAnimFrameId) {
      startWbFadeLoop();
    }
  });

  btnWbClearAll?.addEventListener('click', () => {
    clearWhiteboard();
    showToast(t('toast.whiteboard_cleared'), 'info');
  });

  let currentWbStroke = null;
  if (whiteboardCanvas) {
    function getWhiteboardCoords(e) {
      const rect = whiteboardCanvas.getBoundingClientRect();
      const clientX = e.clientX ?? (e.touches && e.touches[0] ? e.touches[0].clientX : 0);
      const clientY = e.clientY ?? (e.touches && e.touches[0] ? e.touches[0].clientY : 0);
      const pixelX = Math.round(((clientX - rect.left) / (rect.width || 1)) * whiteboardCanvas.width);
      const pixelY = Math.round(((clientY - rect.top) / (rect.height || 1)) * whiteboardCanvas.height);
      return { pixelX, pixelY };
    }

    whiteboardCanvas.addEventListener('pointerdown', (e) => {
      if (!isWhiteboardActive) return;
      e.preventDefault();
      try { whiteboardCanvas.setPointerCapture(e.pointerId); } catch {}
      wbDrawing = true;
      const coords = getWhiteboardCoords(e);
      wbStartPos = { x: coords.pixelX, y: coords.pixelY };
      wbLastPos = { x: coords.pixelX, y: coords.pixelY };

      currentWbStroke = {
        tool: wbCurrentTool,
        color: wbCurrentColor,
        points: [{ x: coords.pixelX, y: coords.pixelY }],
        start: { x: coords.pixelX, y: coords.pixelY },
        end: { x: coords.pixelX, y: coords.pixelY },
        fadeUntil: wbLaserFade ? Date.now() + 5000 : null
      };
      wbStrokes.push(currentWbStroke);
      redrawWhiteboard();
    });

    whiteboardCanvas.addEventListener('pointermove', (e) => {
      if (!isWhiteboardActive || !wbDrawing || !currentWbStroke) return;
      e.preventDefault();
      const coords = getWhiteboardCoords(e);
      if (currentWbStroke.tool === 'arrow') {
        currentWbStroke.end = { x: coords.pixelX, y: coords.pixelY };
      } else {
        currentWbStroke.points.push({ x: coords.pixelX, y: coords.pixelY });
      }
      redrawWhiteboard();
    });

    const finishWbStroke = (e) => {
      if (!isWhiteboardActive || !wbDrawing) return;
      e.preventDefault();
      wbDrawing = false;
      try { whiteboardCanvas.releasePointerCapture(e.pointerId); } catch {}
      redrawWhiteboard();
      if (wbLaserFade && !wbAnimFrameId) {
        startWbFadeLoop();
      }
    };

    whiteboardCanvas.addEventListener('pointerup', finishWbStroke);
    whiteboardCanvas.addEventListener('pointercancel', finishWbStroke);
  }

  // 2b. System Shortcuts & Key Combos Popover Menu
  if (btnShortcutsMenu) {
    btnShortcutsMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      if (shortcutsMenuDropdown) {
        const isOpening = shortcutsMenuDropdown.classList.contains('hidden');
        closeAllDeckDropdowns(isOpening ? shortcutsMenuDropdown : null);
        shortcutsMenuDropdown.classList.toggle('hidden', !isOpening);
        btnShortcutsMenu.classList.toggle('btn-active', isOpening);
        if (isOpening) {
          positionDeckDropdown(btnShortcutsMenu, shortcutsMenuDropdown);
        }
      }
    });
  }


  function updateToolsMenuState() {
    const isAnyActive = (typeof isWhiteboardActive !== 'undefined' && isWhiteboardActive) ||
                        (typeof isLaserActive !== 'undefined' && isLaserActive) ||
                        (typeof isRecording !== 'undefined' && isRecording) ||
                        (typeof isWebcamActive !== 'undefined' && isWebcamActive) ||
                        (typeof isInputBlocked !== 'undefined' && isInputBlocked) ||
                        (typeof isCurtainActive !== 'undefined' && isCurtainActive);
    if (toolsActiveIndicator) {
      toolsActiveIndicator.classList.toggle('hidden', !isAnyActive);
    }
    if (btnMoreToolsMenu) {
      const isOpening = moreToolsMenuDropdown && !moreToolsMenuDropdown.classList.contains('hidden');
      btnMoreToolsMenu.classList.toggle('btn-active', isOpening || isAnyActive);
    }
    if (badgeWhiteboardActive) badgeWhiteboardActive.classList.toggle('hidden', !(typeof isWhiteboardActive !== 'undefined' && isWhiteboardActive));
    if (badgeLaserActive) badgeLaserActive.classList.toggle('hidden', !(typeof isLaserActive !== 'undefined' && isLaserActive));
    if (badgeRecordActive) badgeRecordActive.classList.toggle('hidden', !(typeof isRecording !== 'undefined' && isRecording));
    if (badgeCamActive) badgeCamActive.classList.toggle('hidden', !(typeof isWebcamActive !== 'undefined' && isWebcamActive));
    if (badgeBlockInputActive) badgeBlockInputActive.classList.toggle('hidden', !(typeof isInputBlocked !== 'undefined' && isInputBlocked));
    if (badgeCurtainActive) badgeCurtainActive.classList.toggle('hidden', !(typeof isCurtainActive !== 'undefined' && isCurtainActive));
  }

  if (btnMoreToolsMenu) {
    btnMoreToolsMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      if (moreToolsMenuDropdown) {
        const isOpening = moreToolsMenuDropdown.classList.contains('hidden');
        closeAllDeckDropdowns(isOpening ? moreToolsMenuDropdown : null);
        moreToolsMenuDropdown.classList.toggle('hidden', !isOpening);
        if (isOpening) {
          positionDeckDropdown(btnMoreToolsMenu, moreToolsMenuDropdown);
        }
        updateToolsMenuState();
      }
    });
  }

  btnDropdownWhiteboard?.addEventListener('click', () => {
    btnToggleWhiteboard?.click();
    moreToolsMenuDropdown?.classList.add('hidden');
    updateToolsMenuState();
  });

  btnDropdownLaser?.addEventListener('click', () => {
    btnToggleLaser?.click();
    moreToolsMenuDropdown?.classList.add('hidden');
    updateToolsMenuState();
  });

  btnDropdownScreenshot?.addEventListener('click', () => {
    btnScreenshot?.click();
    moreToolsMenuDropdown?.classList.add('hidden');
  });

  btnDropdownRecord?.addEventListener('click', () => {
    btnRecord?.click();
    moreToolsMenuDropdown?.classList.add('hidden');
    updateToolsMenuState();
  });

  btnDropdownCam?.addEventListener('click', () => {
    btnToggleCam?.click();
    moreToolsMenuDropdown?.classList.add('hidden');
    updateToolsMenuState();
  });

  btnDropdownBlockInput?.addEventListener('click', () => {
    btnToggleBlockInput?.click();
    moreToolsMenuDropdown?.classList.add('hidden');
    updateToolsMenuState();
  });

  btnDropdownCurtain?.addEventListener('click', () => {
    btnToggleCurtain?.click();
    moreToolsMenuDropdown?.classList.add('hidden');
    updateToolsMenuState();
  });

  btnDropdownSnippets?.addEventListener('click', () => {
    moreToolsMenuDropdown?.classList.add('hidden');
    if (snippetsMenuDropdown) {
      const isOpening = snippetsMenuDropdown.classList.contains('hidden');
      snippetsMenuDropdown.classList.toggle('hidden');
      if (isOpening) {
        positionDeckDropdown(btnMoreToolsMenu, snippetsMenuDropdown);
      }
    }
  });

    shortcutsMenuDropdown?.querySelectorAll('[data-system-combo]').forEach(btn => {
    btn.addEventListener('click', () => {
      const combo = btn.getAttribute('data-system-combo');
      if (!combo) return;
      if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
        showToast(t('toast.not_connected'), 'info');
        return;
      }

      ws.send(JSON.stringify({
        type: 'system_hotkey',
        combo: combo
      }));

      const itemTitle = btn.querySelector('.quality-item-title')?.textContent || combo;
      showToast(t('toast.combo_sent', { combo: itemTitle }) || `Đã gửi: ${itemTitle}`, 'info', 2000);

      shortcutsMenuDropdown.classList.add('hidden');
      btnShortcutsMenu?.classList.remove('btn-active');
    });
  });

  // 3. Quick Snippets & Macros Popover Menu
  if (btnSnippetsMenu) {
    btnSnippetsMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      if (snippetsMenuDropdown) {
        const isOpening = snippetsMenuDropdown.classList.contains('hidden');
        closeAllDeckDropdowns(isOpening ? snippetsMenuDropdown : null);
        snippetsMenuDropdown.classList.toggle('hidden', !isOpening);
        btnSnippetsMenu.classList.toggle('btn-active', isOpening);
        if (isOpening) {
          positionDeckDropdown(btnSnippetsMenu, snippetsMenuDropdown);
        }
      }
    });
  }

  snippetsMenuDropdown?.querySelectorAll('[data-macro]').forEach(btn => {
    btn.addEventListener('click', () => {
      const macro = btn.getAttribute('data-macro');
      if (!macro) return;
      if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
        showToast(t('toast.not_connected'), 'info');
        return;
      }
      ws.send(JSON.stringify({
        type: 'quick_macro',
        command: macro,
        mode: currentView === 'terminal' ? 'terminal' : 'gui'
      }));
      showToast(t('toast.macro_sent', { cmd: macro }), 'success');
      snippetsMenuDropdown.classList.add('hidden');
      btnSnippetsMenu?.classList.remove('btn-active');
    });
  });

  // 4. Secure Password / Winlogon Unlock Modal (Zero Clipboard Persistence)
  let sendPasswordMode = 'text_input';

  function openSendPasswordModal(mode = 'text_input') {
    sendPasswordMode = (mode === 'unlock_workstation') ? 'unlock_workstation' : 'text_input';
    const titleEl = document.getElementById('sendPasswordTitle');
    const descEl = document.getElementById('sendPasswordDesc');
    const isUnlock = sendPasswordMode === 'unlock_workstation';
    if (titleEl) {
      titleEl.textContent = isUnlock
        ? (t('modal.unlock_workstation_title') || 'Mở Khóa Màn Hình Máy Trạm (Winlogon)')
        : (t('modal.send_password_title') || 'Gửi Mật Khẩu An Toàn');
    }
    if (descEl) {
      descEl.textContent = isUnlock
        ? (t('modal.unlock_workstation_desc') || 'Bơm tín hiệu SAS, đánh thức màn hình khóa và nhập mật khẩu / Windows Hello PIN trực tiếp vào Winlogon.')
        : (t('modal.send_password_desc') || 'Mật khẩu sẽ được truyền trực tiếp vào bàn phím máy trạm qua chuỗi ký tự mà không lưu vào bộ nhớ tạm (Clipboard).');
    }
    if (btnConfirmSendPassword) {
      btnConfirmSendPassword.textContent = isUnlock
        ? (t('modal.unlock_workstation_btn') || 'Mở Khóa Ngay')
        : (t('modal.send_password_btn') || 'Gửi Ngay');
    }
    if (inputSecurePassword) {
      inputSecurePassword.placeholder = isUnlock
        ? (t('modal.unlock_workstation_ph') || 'Nhập mật khẩu hoặc mã PIN Windows...')
        : (t('snippets.password_placeholder') || 'Nhập mật khẩu cần truyền...');
      inputSecurePassword.value = '';
    }
    if (modalSendPassword) {
      modalSendPassword.classList.remove('hidden');
      if (inputSecurePassword) {
        setTimeout(() => inputSecurePassword.focus(), 60);
      }
    }
  }

  btnOpenPasswordModal?.addEventListener('click', () => {
    snippetsMenuDropdown?.classList.add('hidden');
    btnSnippetsMenu?.classList.remove('btn-active');
    openSendPasswordModal('text_input');
  });

  function closePasswordModal() {
    if (inputSecurePassword) inputSecurePassword.value = '';
    modalSendPassword?.classList.add('hidden');
  }

  btnConfirmSendPassword?.addEventListener('click', () => {
    const pwd = inputSecurePassword?.value || '';
    if (sendPasswordMode !== 'unlock_workstation' && !pwd) {
      showToast(t('toast.enter_clip_content'), 'info');
      return;
    }
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    if (sendPasswordMode === 'unlock_workstation') {
      sendFastControl({ type: 'unlock_workstation', password: pwd });
      closePasswordModal();
      showToast(t('toast.unlock_sent') || 'Đang gửi lệnh mở khóa Winlogon...', 'info');
    } else {
      ws.send(JSON.stringify({ type: 'text_input', text: pwd }));
      closePasswordModal();
      showToast(t('toast.password_sent'), 'success');
    }
  });

  btnCancelSendPassword?.addEventListener('click', closePasswordModal);
  btnCloseSendPassword?.addEventListener('click', closePasswordModal);
  inputSecurePassword?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      btnConfirmSendPassword?.click();
    } else if (e.key === 'Escape') {
      closePasswordModal();
    }
  });

  // --- BLOCK HOST INPUT TOGGLE (Optimistic UI: 0ms) ---
  function updateBlockInputUi(blocked) {
    isInputBlocked = blocked;
    if (btnToggleBlockInput) {
      btnToggleBlockInput.classList.toggle('btn-active', isInputBlocked);
      btnToggleBlockInput.classList.toggle('is-locked', isInputBlocked);
      btnToggleBlockInput.title = isInputBlocked
        ? (typeof t === 'function' ? t('toast.block_input_on') : 'Đang khóa chuột & phím máy đích')
        : (typeof t === 'function' ? t('toast.block_input_off') : 'Khóa chuột & phím máy đích');
    }
    if (typeof updateToolsMenuState === 'function') updateToolsMenuState();
  }

  btnToggleBlockInput?.addEventListener('click', () => {
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    const nextState = !isInputBlocked;
    updateBlockInputUi(nextState);
    showToast(nextState ? (t('toast.block_input_on') || 'Đang khóa chuột & phím máy đích') : (t('toast.block_input_off') || 'Khóa chuột & phím máy đích'), nextState ? 'warning' : 'info');
    ws.send(JSON.stringify({
      type: 'block_input',
      blocked: nextState
    }));
  });

  // Clipboard Push
  btnPushClipboard.addEventListener('click', async () => {
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    const text = clipboardViewer.value;
    if (!text) {
      showToast(t('toast.enter_clip_content'), 'info');
      return;
    }
    lastSyncedClientClipboard = text;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
      } catch {}
    }
    ws.send(JSON.stringify({
      type: 'clipboard_sync',
      text: text
    }));
    showToast(t('toast.pushing_clip'), 'info');
  });

    // Clipboard Pull (Fetch from Host)
    const btnPullClipboard = document.getElementById('btnPullClipboard');
    if (btnPullClipboard) {
      btnPullClipboard.addEventListener('click', () => {
        if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
          showToast(t('toast.not_connected'), 'info');
          return;
        }
        ws.send(JSON.stringify({ type: 'clipboard_pull' }));
        showToast(t('toast.refreshing_clip'), 'info');
      });
    }

  // Direct Unicode Typing (PowerPoint, Word, Terminal, etc.)
  if (btnTypeDirect) {
    btnTypeDirect.addEventListener('click', () => {
      if (!isConnected) {
        showToast(t('toast.not_connected'), 'info');
        return;
      }
      const text = clipboardViewer.value;
      if (!text) {
        showToast(t('toast.enter_type_content'), 'info');
        return;
      }
      ws.send(JSON.stringify({
        type: 'text_input',
        text: text
      }));
      showToast(t('toast.typing_direct_success'), 'success');
    });
  }

  // File Upload via Drag-and-Drop & File Picker
  fileDropzone.addEventListener('click', () => fileInput.click());
  fileDropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    fileDropzone.classList.add('dragover');
  });
  fileDropzone.addEventListener('dragleave', () => fileDropzone.classList.remove('dragover'));
  fileDropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    fileDropzone.classList.remove('dragover');
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      uploadFileToHost(e.dataTransfer.files[0]);
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files && fileInput.files[0]) {
      uploadFileToHost(fileInput.files[0]);
    }
  });

  async function getFilesFromDataTransfer(dataTransfer) {
    const files = [];
    if (dataTransfer.items && dataTransfer.items.length > 0) {
      async function readEntry(entry, path = '') {
        if (!entry) return;
        if (entry.isFile) {
          await new Promise((resolve) => {
            entry.file((f) => {
              const rel = path ? `${path}/${f.name}` : f.name;
              Object.defineProperty(f, 'relativePath', { value: rel, writable: true, configurable: true });
              files.push(f);
              resolve();
            }, () => resolve());
          });
        } else if (entry.isDirectory) {
          const dirReader = entry.createReader();
          const readAllEntries = () => new Promise((resolve) => {
            dirReader.readEntries(async (entries) => {
              if (!entries || entries.length === 0) {
                resolve();
                return;
              }
              const nextPath = path ? `${path}/${entry.name}` : entry.name;
              for (const e of entries) {
                await readEntry(e, nextPath);
              }
              await readAllEntries();
              resolve();
            }, () => resolve());
          });
          await readAllEntries();
        }
      }

      const tasks = [];
      for (let i = 0; i < dataTransfer.items.length; i++) {
        const item = dataTransfer.items[i];
        if (typeof item.webkitGetAsEntry === 'function') {
          const entry = item.webkitGetAsEntry();
          if (entry) tasks.push(readEntry(entry));
        } else {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      await Promise.all(tasks);
    } else if (dataTransfer.files && dataTransfer.files.length > 0) {
      for (let i = 0; i < dataTransfer.files.length; i++) {
        files.push(dataTransfer.files[i]);
      }
    }
    return files;
  }

  const uploadQueue = [];
  let isUploading = false;

  async function processUploadQueue() {
    if (isUploading || uploadQueue.length === 0) return;
    isUploading = true;
    while (uploadQueue.length > 0) {
      const task = uploadQueue.shift();
      try {
        await executeFileUpload(task.file, task.targetDir, task.dropOpts);
      } catch (err) {
        console.error('Upload failed:', err);
      }
    }
    isUploading = false;
  }

  function uploadFileToHost(file, targetDir = '', dropOpts = null) {
    uploadQueue.push({ file, targetDir, dropOpts });
    processUploadQueue();
  }

  async function executeFileUpload(file, targetDir, dropOpts = null) {
    if (!isConnected) {
      showToast(t('toast.connect_before_file'), 'info');
      return;
    }

    const displayName = file.relativePath || file.name;
    uploadFileName.textContent = displayName;
    uploadPercent.textContent = '0%';
    uploadProgressBar.style.width = '0%';
    uploadProgressContainer.classList.remove('hidden');

    if (expTransferProgress) {
      expTransferProgress.classList.remove('hidden');
      expTransferLabel.textContent = t('files.uploading_fmt', { name: displayName, size: formatBytes(file.size) });
      expTransferPercent.textContent = '0%';
      expTransferFill.style.width = '0%';
    }

    const transferId = 'transfer_' + Date.now() + '_' + Math.floor(Math.random() * 10000);
    const chunkSize = 64 * 1024;
    const totalChunks = Math.ceil(file.size / chunkSize) || 1;

    ws.send(JSON.stringify({
      type: 'file_upload_start',
      transfer_id: transferId,
      filename: file.relativePath || file.name,
      filesize: file.size,
      target_dir: targetDir || remoteCurrentPath || 'desktop',
      drop_x: dropOpts ? dropOpts.x : undefined,
      drop_y: dropOpts ? dropOpts.y : undefined,
      auto_paste_drop: Boolean(dropOpts && dropOpts.autoPaste)
    }));

    if (file.size === 0) {
      ws.send(JSON.stringify({
        type: 'file_upload_chunk',
        transfer_id: transferId,
        data: ''
      }));
    } else {
      for (let i = 0; i < totalChunks; i++) {
        const start = i * chunkSize;
        const end = Math.min(file.size, start + chunkSize);
        const slice = file.slice(start, end);
        const buffer = await slice.arrayBuffer();
        const b64 = arrayBufferToBase64(buffer);

        ws.send(JSON.stringify({
          type: 'file_upload_chunk',
          transfer_id: transferId,
          data: b64
        }));

        const progress = Math.round(((i + 1) / totalChunks) * 100);
        uploadPercent.textContent = `${progress}%`;
        uploadProgressBar.style.width = `${progress}%`;
        if (expTransferProgress) {
          expTransferPercent.textContent = `${progress}%`;
          expTransferFill.style.width = `${progress}%`;
        }
      }
    }

    ws.send(JSON.stringify({
      type: 'file_upload_finish',
      transfer_id: transferId
    }));
  }

  // --- DIRECT DRAG & DROP ONTO REMOTE DESKTOP SCREEN ---
  const screenDropOverlay = document.createElement('div');
  screenDropOverlay.className = 'screen-drop-overlay hidden';
  screenDropOverlay.innerHTML = `
    <div class="screen-drop-modal">
      <svg viewBox="0 0 24 24" width="48" height="48" fill="none" stroke="currentColor" stroke-width="2" style="color: var(--accent); margin-bottom: 12px;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
      <div style="font-size: 1.1rem; font-weight: 600; color: #fff;" data-i18n="deck.drop_title">${t('deck.drop_title')}</div>
      <div style="font-size: 0.8rem; color: var(--text-muted); margin-top: 6px;" data-i18n="deck.drop_hint">${t('deck.drop_hint')}</div>
    </div>
  `;
  remoteSection.appendChild(screenDropOverlay);

  let screenDragCounter = 0;
  remoteSection.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (!isConnected || currentView !== 'remote') return;
    screenDragCounter++;
    screenDropOverlay.classList.remove('hidden');
  });

  remoteSection.addEventListener('dragleave', (e) => {
    e.preventDefault();
    screenDragCounter--;
    if (screenDragCounter <= 0) {
      screenDragCounter = 0;
      screenDropOverlay.classList.add('hidden');
    }
  });

  remoteSection.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });

  remoteSection.addEventListener('drop', async (e) => {
    e.preventDefault();
    screenDragCounter = 0;
    screenDropOverlay.classList.add('hidden');
    if (!isConnected || currentView !== 'remote') return;

    if (e.dataTransfer) {
      const rect = remoteCanvas.getBoundingClientRect();
      const dropX = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0.5;
      const dropY = rect.height > 0 ? Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) : 0.5;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'mouse_move', x: dropX, y: dropY }));
      }
      const files = await getFilesFromDataTransfer(e.dataTransfer);
      if (files.length > 0) {
        const destFolder = remoteCurrentPath || 'desktop';
        showToast(t('toast.transferring_desktop', { count: files.length }), 'info');
        files.forEach(f => uploadFileToHost(f, destFolder, { x: dropX, y: dropY, autoPaste: true }));
      } else {
        const droppedText = e.dataTransfer.getData('text/plain');
        if (droppedText && ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'clipboard_sync', text: droppedText }));
          ws.send(JSON.stringify({ type: 'text_input', text: droppedText }));
          showToast(t('toast.drop_paste_success'), 'success');
        }
      }
    }
  });

  // --- Remote File Explorer Engine ---
  function requestBrowsePath(p) {
    if (!isConnected || !ws) return;
    ws.send(JSON.stringify({
      type: 'file_browse_request',
      path: p || ''
    }));
  }

  btnBrowseUp.addEventListener('click', () => {
    if (!remoteCurrentPath) return;
    requestBrowsePath(remoteParentPath);
  });

  if (btnExpandExplorer) {
    btnExpandExplorer.addEventListener('click', () => {
      shelfDrawer.classList.remove('open');
      switchView('files');
    });
  }

  function getFileSvgIcon(item) {
    if (item.is_dir) {
      return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="color: var(--accent); vertical-align: middle; margin-right: 8px;"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`;
    }
    const ext = (item.ext || (item.name ? item.name.slice(item.name.lastIndexOf('.')).toLowerCase() : '')).toLowerCase();

    if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg', '.bmp', '.ico'].includes(ext)) {
      return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="color: #83E8AC; vertical-align: middle; margin-right: 8px;"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;
    }
    if (['.mp4', '.avi', '.mkv', '.mov', '.wmv', '.webm', '.flv'].includes(ext)) {
      return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="color: #F43F5E; vertical-align: middle; margin-right: 8px;"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`;
    }
    if (['.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac'].includes(ext)) {
      return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="color: #A855F7; vertical-align: middle; margin-right: 8px;"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
    }
    if (['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.iso'].includes(ext)) {
      return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="color: #EAB308; vertical-align: middle; margin-right: 8px;"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>`;
    }
    if (['.js', '.ts', '.jsx', '.tsx', '.py', '.html', '.css', '.json', '.c', '.cpp', '.cs', '.java', '.go', '.rs', '.bat', '.ps1', '.sh', '.sql', '.yaml', '.yml'].includes(ext)) {
      return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="color: #34D399; vertical-align: middle; margin-right: 8px;"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>`;
    }
    if (['.ppt', '.pptx', '.pps', '.ppsx', '.odp', '.key'].includes(ext)) {
      return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="color: #F97316; vertical-align: middle; margin-right: 8px;"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/><path d="M7 8h4a2 2 0 0 1 0 4H7z"/></svg>`;
    }
    if (['.txt', '.md', '.doc', '.docx', '.pdf', '.rtf', '.odt', '.csv', '.xlsx', '.xls'].includes(ext)) {
      return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="color: #818CF8; vertical-align: middle; margin-right: 8px;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><line x1="10" y1="9" x2="8" y2="9"/></svg>`;
    }
    return `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" style="color: var(--text-muted); vertical-align: middle; margin-right: 8px;"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  }

  function formatDate(mtime) {
    if (!mtime) return '—';
    const d = new Date(mtime);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // 1. Shelf Folder Browser (Drawer view)
  function renderFolderBrowser(data) {
    if (!data) return;
    remoteCurrentPath = data.current_path || '';
    remoteParentPath = data.parent_path || '';
    currentFolderPath.textContent = remoteCurrentPath || t('files.drive_list');

    if (data.error) {
      remoteFolderList.innerHTML = `<div style="color: #EF4444; font-size: 0.75rem; padding: 10px;">${escapeHtml(data.error)}</div>`;
      return;
    }

    if (!data.items || data.items.length === 0) {
      remoteFolderList.innerHTML = `<div style="color: var(--text-faint); font-size: 0.75rem; padding: 10px;">Thư mục trống</div>`;
      return;
    }

    remoteFolderList.innerHTML = data.items.map(item => {
      const isDir = item.is_dir;
      const icon = getFileSvgIcon(item);
      const sizeStr = isDir ? '' : ` (${formatBytes(item.size)})`;
      return `
        <div class="folder-item" data-path="${escapeHtml(item.path || item.name)}" data-isdir="${isDir}">
          <span class="folder-item__name">${icon} <span class="folder-item__label">${escapeHtml(item.name)}</span><span style="opacity:0.6;font-size:0.75rem;margin-left:4px;">${sizeStr}</span></span>
          <span class="shelf-file-actions">
            ${isDir ? `
              <svg class="shelf-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>
            ` : `
              ${isEditableFile(item.name) ? `
                <button type="button" class="shelf-btn-action btn-shelf-edit" data-path="${escapeHtml(item.path || item.name)}" title="${t('files.action_edit') || 'Chỉnh sửa'}">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
                </button>
              ` : ''}
              <button type="button" class="shelf-btn-action btn-shelf-download" data-path="${escapeHtml(item.path || item.name)}" title="${t('files.action_download') || 'Tải về'}">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
              </button>
            `}
          </span>
        </div>
      `;
    }).join('');

    remoteFolderList.querySelectorAll('.folder-item').forEach(el => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('.btn-shelf-edit')) {
          e.stopPropagation();
          const itemPath = e.target.closest('.btn-shelf-edit').dataset.path;
          openFileInEditor(itemPath);
          return;
        }
        if (e.target.closest('.btn-shelf-download')) {
          e.stopPropagation();
          const itemPath = e.target.closest('.btn-shelf-download').dataset.path;
          ws.send(JSON.stringify({
            type: 'file_download_request',
            filepath: itemPath
          }));
          return;
        }
        const itemPath = el.dataset.path;
        const isDir = el.dataset.isdir === 'true';
        if (isDir) {
          requestBrowsePath(itemPath);
        } else if (isEditableFile(itemPath)) {
          openFileInEditor(itemPath);
        } else {
          ws.send(JSON.stringify({
            type: 'file_download_request',
            filepath: itemPath
          }));
        }
      });
    });
  }

  // 2. Full Dedicated File Explorer
  function renderFullFileExplorer(data) {
    if (!data) return;
    remoteCurrentPath = data.current_path || '';
    remoteParentPath = data.parent_path || '';
    currentExplorerDrives = data.drives || [];
    currentExplorerItems = data.items || [];

    if (currentView === 'files') {
      syncUrlWithState(true);
    }

    // Render Quick Drive Selector Pills
    if (explorerDrivesRow) {
      if (currentExplorerDrives.length > 0) {
        explorerDrivesRow.innerHTML = currentExplorerDrives.map(d => {
          const isAct = remoteCurrentPath.toLowerCase().startsWith(d.path.toLowerCase());
          return `
            <div class="drive-pill ${isAct ? 'active' : ''}" data-drive="${escapeHtml(d.path)}" title="${escapeHtml(d.name)} (${formatBytes(d.used)} / ${formatBytes(d.total)})">
              <span>${escapeHtml(d.name)}</span>
              <div class="drive-pill-bar"><div class="drive-pill-fill" style="width: ${d.percent || 0}%;"></div></div>
              <span style="font-size: 0.7rem; color: var(--text-faint);">${d.total ? formatBytes(d.free) + ' trống' : ''}</span>
            </div>
          `;
        }).join('');

        explorerDrivesRow.querySelectorAll('.drive-pill').forEach(pill => {
          pill.addEventListener('click', () => {
            requestBrowsePath(pill.dataset.drive);
          });
        });
      } else {
        explorerDrivesRow.innerHTML = '';
      }
    }

    // Render Breadcrumbs
    renderBreadcrumbs(remoteCurrentPath);

    // Render Items Table & Grid
    filterAndRenderItems();
  }

  function renderBreadcrumbs(path) {
    if (!explorerBreadcrumbs) return;

    if (!path) {
      explorerBreadcrumbs.innerHTML = `<span class="breadcrumb-item active"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:middle;margin-right:4px;"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/></svg> <span data-i18n="files.drives_list">${t('files.drives_list')}</span></span>`;
      return;
    }

    const segments = [];
    segments.push({
      name: t('files.drives_root'),
      path: '',
      isHome: true
    });

    const isWindows = path.includes(':\\') || path.includes(':/');
    if (isWindows) {
      const parts = path.split(/[/\\]/).filter(Boolean);
      if (parts.length > 0) {
        const drive = parts[0];
        segments.push({
          name: drive.toUpperCase(),
          path: drive + '\\'
        });

        let current = drive;
        for (let i = 1; i < parts.length; i++) {
          current += '\\' + parts[i];
          segments.push({
            name: parts[i],
            path: current
          });
        }
      }
    } else {
      const parts = path.split('/').filter(Boolean);
      let current = '';
      for (const part of parts) {
        current += '/' + part;
        segments.push({
          name: part,
          path: current
        });
      }
    }

    explorerBreadcrumbs.innerHTML = segments.map((seg, idx) => {
      const isLast = idx === segments.length - 1;
      const sep = idx > 0 ? '<span class="breadcrumb-sep">/</span>' : '';
      if (seg.isHome) {
        return `
          <button class="breadcrumb-item" data-path="" title="Trang chủ ổ đĩa">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>
          </button>
        `;
      }
      return `
        ${sep}
        <button class="breadcrumb-item ${isLast ? 'active' : ''}" data-path="${escapeHtml(seg.path)}">
          ${escapeHtml(seg.name)}
        </button>
      `;
    }).join('');

    explorerBreadcrumbs.querySelectorAll('.breadcrumb-item').forEach(btn => {
      btn.addEventListener('click', () => {
        requestBrowsePath(btn.dataset.path);
      });
    });
  }

  function removeVietnameseDiacritics(str) {
    if (!str) return '';
    return str
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[đĐ]/g, m => m === 'đ' ? 'd' : 'D');
  }

  function filterAndRenderItems() {
    if (!explorerTableBody) return;

    const termRaw = (explorerSearchInput?.value || '').trim();
    const termLower = termRaw.toLowerCase().normalize('NFC');
    const termNoAccent = removeVietnameseDiacritics(termLower);

    const filtered = currentExplorerItems.filter(item => {
      if (!termRaw) return true;
      const name = (item.name || '').normalize('NFC');
      const nameLower = name.toLowerCase();
      if (nameLower.includes(termLower)) return true;
      const nameNoAccent = removeVietnameseDiacritics(nameLower);
      return nameNoAccent.includes(termNoAccent);
    });

    let totalDirs = 0;
    let totalFiles = 0;
    let totalSizeBytes = 0;

    filtered.forEach(it => {
      if (it.is_dir) {
        totalDirs++;
      } else {
        totalFiles++;
        totalSizeBytes += (it.size || 0);
      }
    });

    if (expStatusCount) expStatusCount.textContent = t('files.status_summary', { count: filtered.length, dirs: totalDirs, files: totalFiles });
    if (expStatusSize) expStatusSize.textContent = t('files.total_size', { size: formatBytes(totalSizeBytes) });

    const emptyText = termRaw ? t('files.not_found') : t('files.empty_folder');
    if (filtered.length === 0) {
      explorerTableBody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--text-faint); padding: 30px;">${emptyText}</td></tr>`;
      if (explorerGridContainer) explorerGridContainer.innerHTML = `<div style="grid-column: 1/-1; text-align: center; color: var(--text-faint); padding: 30px;">${emptyText}</div>`;
      return;
    }

    // Render Table (List view)
    explorerTableBody.innerHTML = filtered.map(item => {
      const isDir = item.is_dir;
      const icon = getFileSvgIcon(item);
      const sizeStr = isDir ? '—' : formatBytes(item.size);
      const dateStr = formatDate(item.modified);
      const itemPath = escapeHtml(item.path || item.name);

      return `
        <tr class="explorer-row" data-path="${itemPath}" data-isdir="${isDir}">
          <td style="cursor: pointer;">
            <div style="display: flex; align-items: center;">
              ${icon}
              <span class="file-name-text" style="font-weight: ${isDir ? '600' : '400'}; color: ${isDir ? 'var(--text)' : 'var(--text-muted)'};">${escapeHtml(item.name)}</span>
            </div>
          </td>
          <td style="color: var(--text-faint);">${sizeStr}</td>
          <td style="color: var(--text-faint); font-size: 0.75rem;">${dateStr}</td>
          <td style="text-align: right;">
            <div style="display: inline-flex; gap: 4px; align-items: center; justify-content: flex-end;">
              ${!isDir && isEditableFile(item.name) ? `
                <button type="button" class="btn-action-icon btn-action-edit" data-path="${itemPath}" data-name="${escapeHtml(item.name)}" title="${t('files.action_edit_title') || t('files.action_edit')}">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                </button>
              ` : ''}
              <button type="button" class="btn-action-icon btn-action-copy" data-path="${itemPath}" data-name="${escapeHtml(item.name)}" title="${t('files.action_copy_title') || 'Sao chép'}">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              </button>
              <button type="button" class="btn-action-icon btn-action-cut" data-path="${itemPath}" data-name="${escapeHtml(item.name)}" title="${t('files.action_cut_title') || 'Cắt / Di chuyển'}">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>
              </button>
              <button type="button" class="btn-action-icon btn-action-rename" data-path="${itemPath}" data-name="${escapeHtml(item.name)}" title="${t('files.action_rename_title') || 'Đổi tên'}">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
              </button>
              ${!isDir ? `
                <button type="button" class="btn-action-icon btn-action-dl" data-path="${itemPath}" title="${t('files.action_download_title')}">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                </button>
              ` : ''}
              <button type="button" class="btn-action-icon btn-action-del" data-path="${itemPath}" data-name="${escapeHtml(item.name)}" title="${t('files.action_delete_title')}">
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');

    // Render Grid Cards
    if (explorerGridContainer) {
      explorerGridContainer.innerHTML = filtered.map(item => {
        const isDir = item.is_dir;
        const icon = getFileSvgIcon(item);
        const sizeStr = isDir ? t('files.folder_type') : formatBytes(item.size);
        const itemPath = escapeHtml(item.path || item.name);

        return `
          <div class="grid-item" data-path="${itemPath}" data-isdir="${isDir}" title="${escapeHtml(item.name)} (${sizeStr})">
            <div class="grid-item-icon" style="transform: scale(1.6); margin-bottom: 12px;">${icon}</div>
            <div class="grid-item-name">${escapeHtml(item.name)}</div>
            <div class="grid-item-size">${sizeStr}</div>
            <div class="grid-item-actions">
              ${!isDir && isEditableFile(item.name) ? `
                <button type="button" class="btn-action-icon btn-grid-edit" data-path="${itemPath}" data-name="${escapeHtml(item.name)}" title="${t('files.action_edit_title') || 'Chỉnh sửa'}" style="width:24px;height:24px;">
                  <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                </button>
              ` : ''}
              <button type="button" class="btn-action-icon btn-grid-copy" data-path="${itemPath}" data-name="${escapeHtml(item.name)}" title="${t('files.action_copy_title') || 'Sao chép'}" style="width:24px;height:24px;">
                <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
              </button>
              <button type="button" class="btn-action-icon btn-grid-cut" data-path="${itemPath}" data-name="${escapeHtml(item.name)}" title="${t('files.action_cut_title') || 'Cắt / Di chuyển'}" style="width:24px;height:24px;">
                <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>
              </button>
              <button type="button" class="btn-action-icon btn-grid-rename" data-path="${itemPath}" data-name="${escapeHtml(item.name)}" title="${t('files.action_rename_title') || 'Đổi tên'}" style="width:24px;height:24px;">
                <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
              </button>
              ${!isDir ? `
                <button type="button" class="btn-action-icon btn-grid-dl" data-path="${itemPath}" title="${t('files.action_download_title') || 'Tải về'}" style="width:24px;height:24px;">
                  <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                </button>
              ` : ''}
              <button type="button" class="btn-action-icon btn-grid-del" data-path="${itemPath}" data-name="${escapeHtml(item.name)}" title="${t('files.action_delete_title') || 'Xóa'}" style="width:24px;height:24px;">
                <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>
          </div>
        `;
      }).join('');
    }

    // Bind Row Double-click & Click
    explorerTableBody.querySelectorAll('.explorer-row').forEach(row => {
      row.addEventListener('dblclick', () => {
        const p = row.dataset.path;
        const isDir = row.dataset.isdir === 'true';
        if (isDir) {
          requestBrowsePath(p);
        } else if (isEditableFile(p)) {
          openFileInEditor(p);
        } else {
          ws.send(JSON.stringify({ type: 'file_download_request', filepath: p }));
        }
      });
      row.querySelector('.file-name-text')?.addEventListener('click', (e) => {
        const p = row.dataset.path;
        const isDir = row.dataset.isdir === 'true';
        if (isDir) {
          requestBrowsePath(p);
        }
      });
    });

    explorerTableBody.querySelectorAll('.btn-action-edit').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openFileInEditor(btn.dataset.path);
      });
    });

    explorerTableBody.querySelectorAll('.btn-action-dl').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        ws.send(JSON.stringify({ type: 'file_download_request', filepath: btn.dataset.path }));
      });
    });

    function onCopyClick(path, name) {
      explorerClipboard = { action: 'copy', path, name };
      updatePasteButtonState();
      showToast(t('files.toast_copied', { name }) || `Đã sao chép "${name}". Chọn thư mục đích và nhấn Dán.`);
    }

    function onCutClick(path, name) {
      explorerClipboard = { action: 'cut', path, name };
      updatePasteButtonState();
      showToast(t('files.toast_cut', { name }) || `Đã cắt "${name}". Chọn thư mục đích và nhấn Dán.`);
    }

    async function onRenameClick(path, name) {
      const newName = await showPromptModal({
        title: t('files.rename_title') || 'Đổi tên tệp / thư mục',
        message: t('files.rename_msg', { name }),
        defaultValue: name,
        confirmText: t('dialog.btn_confirm') || 'Đổi tên',
        cancelText: t('dialog.btn_cancel') || 'Hủy'
      });
      if (newName && newName.trim() && newName.trim() !== name) {
        ws.send(JSON.stringify({
          type: 'file_rename_request',
          old_path: path,
          new_name: newName.trim()
        }));
      }
    }

    async function onDeleteClick(path, name) {
      const confirmed = await showConfirmModal({
        title: t('files.delete_title'),
        message: t('files.delete_confirm', { name: name }),
        confirmText: t('dialog.btn_delete') || 'Xóa',
        cancelText: t('dialog.btn_cancel') || 'Hủy',
        danger: true
      });
      if (confirmed) {
        ws.send(JSON.stringify({ type: 'file_delete_request', filepath: path }));
      }
    }

    explorerTableBody.querySelectorAll('.btn-action-copy').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onCopyClick(btn.dataset.path, btn.dataset.name);
      });
    });

    explorerTableBody.querySelectorAll('.btn-action-cut').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onCutClick(btn.dataset.path, btn.dataset.name);
      });
    });

    explorerTableBody.querySelectorAll('.btn-action-rename').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onRenameClick(btn.dataset.path, btn.dataset.name);
      });
    });

    explorerTableBody.querySelectorAll('.btn-action-del').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        onDeleteClick(btn.dataset.path, btn.dataset.name);
      });
    });

    explorerTableBody.querySelectorAll('.btn-action-edit').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openFileInEditor(btn.dataset.path);
      });
    });

    explorerTableBody.querySelectorAll('.btn-action-dl').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        ws.send(JSON.stringify({
          type: 'file_download_request',
          filepath: btn.dataset.path
        }));
      });
    });

    if (explorerGridContainer) {
      explorerGridContainer.querySelectorAll('.grid-item').forEach(card => {
        card.addEventListener('dblclick', () => {
          const p = card.dataset.path;
          const isDir = card.dataset.isdir === 'true';
          if (isDir) {
            requestBrowsePath(p);
          } else if (isEditableFile(p)) {
            openFileInEditor(p);
          } else {
            ws.send(JSON.stringify({ type: 'file_download_request', filepath: p }));
          }
        });
        card.addEventListener('click', () => {
          const p = card.dataset.path;
          const isDir = card.dataset.isdir === 'true';
          if (isDir) {
            requestBrowsePath(p);
          }
        });

        card.querySelectorAll('.btn-grid-copy').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onCopyClick(btn.dataset.path, btn.dataset.name);
          });
        });

        card.querySelectorAll('.btn-grid-cut').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onCutClick(btn.dataset.path, btn.dataset.name);
          });
        });

        card.querySelectorAll('.btn-grid-rename').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onRenameClick(btn.dataset.path, btn.dataset.name);
          });
        });

        card.querySelectorAll('.btn-grid-del').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            onDeleteClick(btn.dataset.path, btn.dataset.name);
          });
        });

        card.querySelectorAll('.btn-grid-edit').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            openFileInEditor(btn.dataset.path);
          });
        });

        card.querySelectorAll('.btn-grid-dl').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            ws.send(JSON.stringify({
              type: 'file_download_request',
              filepath: btn.dataset.path
            }));
          });
        });
      });
    }
  }

  // Bind Explorer Controls
  if (btnExpUp) {
    btnExpUp.addEventListener('click', () => {
      if (remoteParentPath !== undefined) {
        requestBrowsePath(remoteParentPath);
      }
    });
  }

  if (btnExpRefresh) {
    btnExpRefresh.addEventListener('click', () => {
      requestBrowsePath(remoteCurrentPath);
    });
  }

  if (btnExpNewFolder) {
    btnExpNewFolder.addEventListener('click', async () => {
      if (!remoteCurrentPath) {
        showToast(t('toast.select_dir_before_mkdir'), 'info');
        return;
      }
      const folderName = await showPromptModal({
        title: t('files.new_folder_title') || 'Tạo thư mục mới',
        message: t('files.new_folder_msg'),
        defaultValue: 'New Folder',
        placeholder: t('files.new_folder_ph'),
        confirmText: t('dialog.btn_confirm') || 'Tạo thư mục',
        cancelText: t('dialog.btn_cancel') || 'Hủy'
      });
      if (folderName && folderName.trim()) {
        ws.send(JSON.stringify({
          type: 'file_create_folder_request',
          parent_dir: remoteCurrentPath,
          name: folderName.trim()
        }));
      }
    });
  }

  if (btnExpUpload && expFileInput) {
    btnExpUpload.addEventListener('click', () => {
      if (!remoteCurrentPath) {
        showToast(t('toast.select_dir_before_upload'), 'info');
        return;
      }
      expFileInput.click();
    });

    expFileInput.addEventListener('change', () => {
      if (!expFileInput.files || expFileInput.files.length === 0) return;
      Array.from(expFileInput.files).forEach(file => {
        uploadFileToHost(file, remoteCurrentPath);
      });
      expFileInput.value = '';
    });
  }

  // Direct Path Input Toggling
  if (btnTogglePathInput) {
    btnTogglePathInput.addEventListener('click', () => {
      const isHidden = explorerPathInputWrap.classList.contains('hidden');
      if (isHidden) {
        explorerPathInputWrap.classList.remove('hidden');
        explorerBreadcrumbs.classList.add('hidden');
        btnTogglePathInput.classList.add('hidden');
        explorerDirectPathInput.value = remoteCurrentPath;
        explorerDirectPathInput.focus();
        explorerDirectPathInput.select();
      } else {
        explorerPathInputWrap.classList.add('hidden');
        explorerBreadcrumbs.classList.remove('hidden');
        btnTogglePathInput.classList.remove('hidden');
      }
    });
  }

  if (btnGoDirectPath) {
    btnGoDirectPath.addEventListener('click', () => {
      const pathVal = explorerDirectPathInput.value.trim();
      if (pathVal) {
        requestBrowsePath(pathVal);
        explorerPathInputWrap.classList.add('hidden');
        explorerBreadcrumbs.classList.remove('hidden');
        btnTogglePathInput?.classList.remove('hidden');
      }
    });
  }

  if (explorerDirectPathInput) {
    explorerDirectPathInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const pathVal = explorerDirectPathInput.value.trim();
        if (pathVal) {
          requestBrowsePath(pathVal);
          explorerPathInputWrap.classList.add('hidden');
          explorerBreadcrumbs.classList.remove('hidden');
        }
      } else if (e.key === 'Escape') {
        explorerPathInputWrap.classList.add('hidden');
        explorerBreadcrumbs.classList.remove('hidden');
      }
    });
  }

  if (btnCancelDirectPath) {
    btnCancelDirectPath.addEventListener('click', () => {
      explorerPathInputWrap.classList.add('hidden');
      explorerBreadcrumbs.classList.remove('hidden');
      btnTogglePathInput?.classList.remove('hidden');
    });
  }

  // Search Filter
  if (explorerSearchInput) {
    explorerSearchInput.addEventListener('input', () => {
      filterAndRenderItems();
    });
  }

  // View Mode: List vs Grid
  if (btnModeList && btnModeGrid) {
    const viewSeg = document.getElementById('viewModeSeg');
    btnModeList.addEventListener('click', () => {
      explorerViewMode = 'list';
      btnModeList.classList.add('on');
      btnModeGrid.classList.remove('on');
      explorerListContainer.classList.remove('hidden');
      explorerGridContainer.classList.add('hidden');
      if (viewSeg) placeIndicator(viewSeg);
    });

    btnModeGrid.addEventListener('click', () => {
      explorerViewMode = 'grid';
      btnModeGrid.classList.add('on');
      btnModeList.classList.remove('on');
      explorerListContainer.classList.add('hidden');
      explorerGridContainer.classList.remove('hidden');
      if (viewSeg) placeIndicator(viewSeg);
    });
  }

  // Drag and drop onto Explorer
  if (explorerDropTarget) {
    explorerDropTarget.addEventListener('dragover', (e) => {
      e.preventDefault();
      explorerDropTarget.classList.add('drag-over');
    });
    explorerDropTarget.addEventListener('dragleave', () => {
      explorerDropTarget.classList.remove('drag-over');
    });
    explorerDropTarget.addEventListener('drop', async (e) => {
      e.preventDefault();
      explorerDropTarget.classList.remove('drag-over');
      if (e.dataTransfer) {
        const files = await getFilesFromDataTransfer(e.dataTransfer);
        if (files.length > 0) {
          showToast(t('toast.uploading_to_cur_dir', { count: files.length }), 'info');
          files.forEach(f => uploadFileToHost(f, remoteCurrentPath));
        }
      }
    });
  }

  function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  function arrayBufferToBase64(buffer) {
    let binary = '';
    const bytes = new Uint8Array(buffer);
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return window.btoa(binary);
  }

  function base64ToArrayBuffer(base64) {
    const binary = window.atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }

  // --- DIRECT ONLINE FILE EDITOR CONTROLLER ---
  const EDITABLE_EXTENSIONS = new Set([
    '.txt', '.json', '.js', '.jsx', '.ts', '.tsx', '.py', '.html', '.htm',
    '.css', '.scss', '.sass', '.less', '.log', '.bat', '.cmd', '.ps1', '.sh',
    '.ini', '.cfg', '.conf', '.config', '.xml', '.yaml', '.yml', '.md', '.markdown',
    '.env', '.csv', '.sql', '.php', '.java', '.c', '.cpp', '.h', '.hpp',
    '.cs', '.go', '.rs', '.lua', '.properties', '.toml', '.gitignore',
    '.dockerfile', '.vue', '.svelte', '.rb', '.pl', '.r', '.dart', '.swift',
    '.kt', '.gradle', '.svg', '.lock'
  ]);

  function isEditableFile(filename) {
    if (!filename) return false;
    const cleanName = filename.split(/[/\\]/).pop();
    const dotIdx = cleanName.lastIndexOf('.');
    if (dotIdx === -1) return true; // Extensionless file like Makefile, .env, Dockerfile
    const ext = cleanName.substring(dotIdx).toLowerCase();
    return EDITABLE_EXTENSIONS.has(ext);
  }

  function openFileInEditor(filepath) {
    if (!isConnected) {
      showToast(t('toast.connect_before_edit'), 'info');
      return;
    }
    showToast(t('toast.opening_remote_file'), 'info', 1500);
    currentEditingFilePath = filepath;
    ws.send(JSON.stringify({
      type: 'file_read_request',
      filepath: filepath
    }));
  }

  function handleFileReadResponse(msg) {
    if (!msg.success) {
      showToast(t('toast.open_file_failed', { error: msg.error }), 'error');
      return;
    }
    editorFileName.textContent = msg.filename || 'Tệp không tên';
    editorFilePath.textContent = msg.filepath || '';
    editorFilePath.title = msg.filepath || '';
    fileEditorTextarea.value = msg.content || '';
    currentEditorOriginalContent = msg.content || '';
    editorDirtyBadge.textContent = t('editor.saved');
    editorDirtyBadge.className = 'editor-badge editor-badge--clean';
    editorEncodingBadge.textContent = (msg.encoding || 'UTF-8').toUpperCase();
    editorSaveTime.textContent = t('editor.saved_at', { time: new Date().toLocaleTimeString() });
    updateEditorStats();
    fileEditorModal.classList.remove('hidden');
    setTimeout(() => fileEditorTextarea.focus(), 60);
  }

  function handleFileSaveResponse(msg) {
    btnSaveFile.disabled = false;
    btnSaveFile.style.opacity = '1';
    if (msg.success) {
      currentEditorOriginalContent = fileEditorTextarea.value;
      editorDirtyBadge.textContent = t('editor.saved');
      editorDirtyBadge.className = 'editor-badge editor-badge--clean';
      editorSaveTime.textContent = t('editor.saved_at', { time: new Date().toLocaleTimeString() });
      showToast(t('editor.save_success'), 'success');
      if (currentView === 'files') {
        requestBrowsePath(remoteCurrentPath);
      }
    } else {
      editorSaveTime.textContent = t('editor.save_error', { error: msg.error || '' });
      showToast(t('editor.save_error', { error: msg.error || '' }), 'error');
    }
  }

  function saveCurrentFile() {
    if (!currentEditingFilePath) return;
    if (!isConnected) {
      showToast(t('editor.save_error', { error: t('ro.disconnected') }), 'error');
      return;
    }
    btnSaveFile.disabled = true;
    btnSaveFile.style.opacity = '0.6';
    editorSaveTime.textContent = t('editor.saving');
    ws.send(JSON.stringify({
      type: 'file_save_request',
      filepath: currentEditingFilePath,
      content: fileEditorTextarea.value,
      encoding: 'utf-8'
    }));
  }

  async function closeFileEditor() {
    const isDirty = fileEditorTextarea.value !== currentEditorOriginalContent;
    if (isDirty) {
      const confirmed = await showConfirmModal({
        title: t('dialog.confirm_title') || 'Đóng tệp chưa lưu',
        message: t('editor.discard_confirm') || 'Tập tin đã được chỉnh sửa nhưng chưa lưu. Bạn có chắc chắn muốn đóng mà không lưu?',
        confirmText: t('dialog.btn_discard') || 'Đóng & Hủy',
        cancelText: t('dialog.btn_keep_editing') || 'Tiếp tục sửa',
        danger: true
      });
      if (!confirmed) {
        return;
      }
    }
    fileEditorModal.classList.add('hidden');
    currentEditingFilePath = '';
    currentEditorOriginalContent = '';
  }

  function updateEditorStats() {
    const val = fileEditorTextarea.value || '';
    const lines = val.split('\n').length;
    const chars = val.length;
    editorStats.textContent = t('editor.stats', { lines: lines.toLocaleString(), chars: chars.toLocaleString() });
    updateCursorPos();
  }

  function updateCursorPos() {
    const val = fileEditorTextarea.value || '';
    const selStart = fileEditorTextarea.selectionStart || 0;
    const upToCursor = val.substring(0, selStart);
    const lineNum = upToCursor.split('\n').length;
    const lastNewline = upToCursor.lastIndexOf('\n');
    const colNum = lastNewline === -1 ? selStart + 1 : selStart - lastNewline;
    editorCursorPos.textContent = t('editor.cursor', { line: lineNum, col: colNum });
  }

  if (fileEditorTextarea) {
    fileEditorTextarea.addEventListener('input', () => {
      const isDirty = fileEditorTextarea.value !== currentEditorOriginalContent;
      editorDirtyBadge.textContent = isDirty ? t('editor.dirty') : t('editor.saved');
      editorDirtyBadge.className = isDirty ? 'editor-badge editor-badge--dirty' : 'editor-badge editor-badge--clean';
      updateEditorStats();
    });

    fileEditorTextarea.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        saveCurrentFile();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const start = fileEditorTextarea.selectionStart;
        const end = fileEditorTextarea.selectionEnd;
        fileEditorTextarea.value = fileEditorTextarea.value.substring(0, start) + '  ' + fileEditorTextarea.value.substring(end);
        fileEditorTextarea.selectionStart = fileEditorTextarea.selectionEnd = start + 2;
        fileEditorTextarea.dispatchEvent(new Event('input'));
      } else if (e.key === 'Escape') {
        closeFileEditor();
      }
    });

    fileEditorTextarea.addEventListener('keyup', updateCursorPos);
    fileEditorTextarea.addEventListener('click', updateCursorPos);
  }

  if (editorWrapCheckbox) {
    editorWrapCheckbox.addEventListener('change', () => {
      fileEditorTextarea.style.whiteSpace = editorWrapCheckbox.checked ? 'pre-wrap' : 'pre';
      fileEditorTextarea.style.wordBreak = editorWrapCheckbox.checked ? 'break-all' : 'normal';
    });
  }

  if (btnSaveFile) {
    btnSaveFile.addEventListener('click', saveCurrentFile);
  }

  if (btnCloseFileEditor) {
    btnCloseFileEditor.addEventListener('click', closeFileEditor);
  }

  if (fileEditorModal) {
    fileEditorModal.addEventListener('click', (e) => {
      if (e.target === fileEditorModal) {
        closeFileEditor();
      }
    });
  }

  // --- AUDIT LOGS MANAGEMENT ---
  async function loadAuditLogs() {
    if (!authToken) {
      if (auditTableBody) {
        auditTableBody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--text-faint); padding: 24px;">Vui lòng đăng nhập để xem nhật ký kiểm toán</td></tr>';
      }
      return;
    }

    const action = auditActionFilter ? auditActionFilter.value : 'all';
    const search = auditSearchInput ? auditSearchInput.value.trim() : '';
    const offset = auditPage * auditLimit;

    const params = new URLSearchParams({
      limit: auditLimit,
      offset: offset
    });
    if (action && action !== 'all') params.set('action', action);
    if (search) params.set('search', search);

    try {
      const res = await apiFetch(`/api/audit-logs?${params.toString()}`);
      if (res && res.success) {
        auditTotal = res.total || 0;
        renderAuditLogs(res.logs || [], auditTotal);
      } else {
        showToast(res.message || t('toast.audit_load_failed'), 'error');
      }
    } catch (err) {
      showToast(t('toast.audit_load_failed', { error: err.message }), 'error');
    }
  }

  function getActionBadge(action) {
    if (!action) action = 'UNKNOWN';
    let color = '#94A3B8';
    let bg = 'rgba(148, 163, 184, 0.12)';
    let text = action;

    switch (action) {
      case 'SESSION_CONNECTED':
        color = '#22C55E'; bg = 'rgba(34, 197, 94, 0.15)'; text = t('audit.badge_session_conn'); break;
      case 'SESSION_DISCONNECTED':
        color = '#EF4444'; bg = 'rgba(239, 68, 68, 0.15)'; text = t('audit.badge_session_disc'); break;
      case 'SESSION_KILLED':
        color = '#EF4444'; bg = 'rgba(239, 68, 68, 0.15)'; text = t('audit.badge_session_killed'); break;
      case 'CONNECT_PIN_FAILED':
        color = '#F43F5E'; bg = 'rgba(244, 63, 94, 0.15)'; text = t('audit.badge_pin_fail'); break;
      case 'CONNECT_AUTH_FAILED':
        color = '#F43F5E'; bg = 'rgba(244, 63, 94, 0.15)'; text = t('audit.badge_connect_auth_failed'); break;
      case 'HOST_ONLINE':
        color = '#83E8AC'; bg = 'rgba(131, 232, 172, 0.15)'; text = t('audit.badge_host_online'); break;
      case 'HOST_OFFLINE':
        color = '#64748B'; bg = 'rgba(100, 116, 139, 0.15)'; text = t('audit.badge_host_offline'); break;
      case 'CMD_EXEC':
        color = '#83E8AC'; bg = 'rgba(131, 232, 172, 0.15)'; text = t('audit.badge_cmd'); break;
      case 'FILE_BROWSE':
        color = '#A855F7'; bg = 'rgba(168, 85, 247, 0.15)'; text = t('audit.badge_file_browse'); break;
      case 'FILE_READ':
        color = '#A855F7'; bg = 'rgba(168, 85, 247, 0.15)'; text = t('audit.badge_file_read'); break;
      case 'FILE_SAVE':
        color = '#A855F7'; bg = 'rgba(168, 85, 247, 0.15)'; text = t('audit.badge_file_save'); break;
      case 'FILE_DOWNLOAD':
        color = '#A855F7'; bg = 'rgba(168, 85, 247, 0.15)'; text = t('audit.badge_file_dl'); break;
      case 'FILE_UPLOAD':
        color = '#10B981'; bg = 'rgba(16, 185, 129, 0.15)'; text = t('audit.badge_file_ul'); break;
      case 'FILE_DELETE':
        color = '#EF4444'; bg = 'rgba(239, 68, 68, 0.15)'; text = t('audit.badge_file_del'); break;
      case 'FILE_MKDIR':
        color = '#A855F7'; bg = 'rgba(168, 85, 247, 0.15)'; text = t('audit.badge_file_mkdir'); break;
      case 'PROCESS_KILL':
        color = '#EF4444'; bg = 'rgba(239, 68, 68, 0.15)'; text = t('audit.badge_proc_kill'); break;
      case 'POWER_ACTION':
        color = '#F59E0B'; bg = 'rgba(245, 158, 11, 0.15)'; text = t('audit.badge_power'); break;
      case 'BLOCK_INPUT':
        color = '#EAB308'; bg = 'rgba(234, 179, 8, 0.15)'; text = t('audit.badge_input_lock'); break;
      case 'CLIPBOARD_SYNC':
        color = '#06B6D4'; bg = 'rgba(6, 182, 212, 0.15)'; text = t('audit.badge_clipboard_sync'); break;
      case 'AUTH_LOGIN':
        color = '#10B981'; bg = 'rgba(16, 185, 129, 0.15)'; text = t('audit.badge_login'); break;
      case 'AUTH_LOGIN_FAILED':
        color = '#EF4444'; bg = 'rgba(239, 68, 68, 0.15)'; text = t('audit.badge_login_fail'); break;
      case 'AUTH_LOGOUT':
        color = '#94A3B8'; bg = 'rgba(148, 163, 184, 0.15)'; text = t('audit.badge_auth_logout'); break;
      case 'AUTH_REGISTER':
        color = '#10B981'; bg = 'rgba(16, 185, 129, 0.15)'; text = t('audit.badge_register'); break;
      case 'AUTH_GOOGLE':
        color = '#3B82F6'; bg = 'rgba(59, 130, 246, 0.15)'; text = t('audit.badge_auth_google'); break;
      case 'DEVICE_LINKED':
        color = '#83E8AC'; bg = 'rgba(131, 232, 172, 0.15)'; text = t('audit.badge_device_link'); break;
      case 'DEVICE_DELETED':
        color = '#EF4444'; bg = 'rgba(239, 68, 68, 0.15)'; text = t('audit.badge_device_deleted'); break;
      case 'DEVICE_META_UPDATED':
        color = '#3B82F6'; bg = 'rgba(59, 130, 246, 0.15)'; text = t('audit.badge_device_meta_updated'); break;
      case 'TUNNEL_OPEN':
        color = '#06B6D4'; bg = 'rgba(6, 182, 212, 0.15)'; text = t('audit.badge_tunnel_open'); break;
      case 'TEST_TURSO_INTEGRATION':
        color = '#3B82F6'; bg = 'rgba(59, 130, 246, 0.15)'; text = t('audit.badge_test_turso_integration'); break;
      default: {
        const badgeKey = 'audit.badge_' + action.toLowerCase();
        const translated = t(badgeKey);
        text = (translated && translated !== badgeKey) ? translated : action.replace(/_/g, ' ');
        if (/FAIL|ERR|DELETE|KILL|BLOCK|DISC/i.test(action)) {
          color = '#EF4444'; bg = 'rgba(239, 68, 68, 0.15)';
        } else if (/LOGIN|ONLINE|CONN|LINK|REGISTER|UPLOAD/i.test(action)) {
          color = '#22C55E'; bg = 'rgba(34, 197, 94, 0.15)';
        } else if (/FILE|READ|SAVE|DIR|BROWSE|COPY|MOVE|RENAME|MKDIR/i.test(action)) {
          color = '#A855F7'; bg = 'rgba(168, 85, 247, 0.15)';
        } else if (/POWER|LOCK|WOL|UAC|ELEV|CONFIG/i.test(action)) {
          color = '#F59E0B'; bg = 'rgba(245, 158, 11, 0.15)';
        } else if (/TUNNEL|CLIP|CHAT|CMD/i.test(action)) {
          color = '#06B6D4'; bg = 'rgba(6, 182, 212, 0.15)';
        } else if (/TEST|TURSO|META|RESOLV/i.test(action)) {
          color = '#3B82F6'; bg = 'rgba(59, 130, 246, 0.15)';
        }
        break;
      }
    }

    return `<span style="display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 0.7rem; font-weight: 600; color: ${color}; background: ${bg}; border: 1px solid ${color}40; letter-spacing: 0.02em;">${escapeHtml(text)}</span>`;
  }

  function formatAuditDetails(action, detailsStr) {
    if (!detailsStr) return '--';
    let d;
    try {
      d = typeof detailsStr === 'object' ? detailsStr : JSON.parse(detailsStr);
    } catch {
      return escapeHtml(String(detailsStr));
    }

    if (action === 'CMD_EXEC') {
      return `<code style="color: var(--accent); background: var(--ink-2); padding: 2px 6px; border-radius: 4px;">${escapeHtml(d.command || '')}</code>`;
    }
    if (action === 'FILE_BROWSE' || action === 'FILE_MKDIR') {
      return `${t('audit.detail_folder')}: <code style="color: var(--text);">${escapeHtml(d.path || '')}</code>`;
    }
    if (action === 'FILE_READ' || action === 'FILE_SAVE') {
      return `${t('audit.detail_file')}: <strong style="color: var(--text);">${escapeHtml(d.filename || d.path || '')}</strong>`;
    }
    if (action === 'FILE_DOWNLOAD') {
      return `${t('audit.detail_file')}: <strong style="color: var(--text);">${escapeHtml(d.filename || '')}</strong> (${escapeHtml(d.path || '')})`;
    }
    if (action === 'FILE_UPLOAD') {
      return `${t('audit.detail_file')}: <strong style="color: var(--text);">${escapeHtml(d.filename || '')}</strong> (${formatBytes(d.size || 0)}) → ${escapeHtml(d.path || '')}`;
    }
    if (action === 'FILE_DELETE') {
      return `${t('audit.detail_deleted')}: <code style="color: #EF4444;">${escapeHtml(d.path || '')}</code>`;
    }
    if (action === 'PROCESS_KILL') {
      return `PID: <strong>${d.pid}</strong> (${escapeHtml(d.name || '')})`;
    }
    if (action === 'POWER_ACTION') {
      return `${t('audit.detail_action')}: <strong>${escapeHtml(d.action || '')}</strong>`;
    }
    if (action === 'BLOCK_INPUT') {
      return `${t('audit.detail_status')}: <strong>${d.blocked ? t('audit.detail_input_blocked') : t('audit.detail_input_unblocked')}</strong>`;
    }
    if (action === 'SESSION_DISCONNECTED') {
      return `${t('audit.detail_duration')}: <strong>${escapeHtml(d.durationText || (d.durationSec + 's'))}</strong>`;
    }
    if (action === 'DEVICE_DELETED') {
      return `${t('audit.detail_unlinked_device')}: <code style="color: #EF4444;">${escapeHtml(d.deviceId || d.id || '')}</code>`;
    }
    if (action === 'TEST_TURSO_INTEGRATION') {
      return `<span style="color: var(--accent); font-weight: 500;">${t('audit.detail_turso_ok')}</span>`;
    }
    if (action === 'DEVICE_LINKED') {
      return `${t('audit.detail_device_id')}: <code style="color: var(--accent);">${escapeHtml(d.deviceId || d.id || '')}</code>`;
    }

    const items = Object.entries(d).map(([k, v]) => {
      let keyLabel = k;
      if (k === 'status') keyLabel = t('audit.detail_status');
      else if (k === 'method') keyLabel = t('audit.detail_method');
      else if (k === 'deviceId') keyLabel = t('audit.detail_device_id');
      else if (k === 'reason') keyLabel = t('audit.detail_reason');
      else if (k === 'clientIp') keyLabel = t('audit.detail_client_ip');
      else if (k === 'width' && d.height) return `${t('audit.detail_resolution')}: <strong>${d.width}×${d.height}</strong> (${d.monitors || 1} ${t('audit.detail_monitors')})`;
      else if (k === 'height' || k === 'monitors') return null;
      else if (k === 'machineId' && !v) return null;

      let valText = String(v);
      if (v === 'success') valText = `<span style="color: #22C55E;">${t('audit.detail_success')}</span>`;
      else if (v === 'failed' || v === 'failure') valText = `<span style="color: #EF4444;">${t('audit.detail_failure')}</span>`;
      else if (v === 'password') valText = t('audit.detail_password');

      return `${escapeHtml(keyLabel)}: ${valText}`;
    }).filter(Boolean);

    return items.join(' | ') || '--';
  }

  function renderAuditLogs(logs, total) {
    if (!auditTableBody) return;
    if (!logs || logs.length === 0) {
      auditTableBody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-faint); padding: 24px;">${t('audit.empty')}</td></tr>`;
      if (auditPageSummary) auditPageSummary.textContent = t('audit.summary', { showing: '0', total: '0' });
      if (btnAuditPrev) btnAuditPrev.disabled = true;
      if (btnAuditNext) btnAuditNext.disabled = true;
      if (auditPageIndicator) auditPageIndicator.textContent = '1 / 1';
      return;
    }

    const totalPages = Math.ceil(total / auditLimit) || 1;
    const startIdx = auditPage * auditLimit + 1;
    const endIdx = Math.min((auditPage + 1) * auditLimit, total);
    if (auditPageSummary) auditPageSummary.textContent = t('audit.summary', { showing: `${startIdx} - ${endIdx}`, total });
    if (auditPageIndicator) auditPageIndicator.textContent = `${auditPage + 1} / ${totalPages}`;

    if (btnAuditPrev) btnAuditPrev.disabled = auditPage <= 0;
    if (btnAuditNext) btnAuditNext.disabled = auditPage >= totalPages - 1;

    auditTableBody.innerHTML = logs.map(l => {
      const dt = new Date(l.timestamp);
      const timeStr = `${String(dt.getDate()).padStart(2, '0')}/${String(dt.getMonth() + 1).padStart(2, '0')} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}:${String(dt.getSeconds()).padStart(2, '0')}`;
      const actionBadge = getActionBadge(l.action);
      const userDisplay = escapeHtml(l.username || t('audit.anonymous'));
      const ipDisplay = escapeHtml(l.client_ip || '127.0.0.1');
      const deviceDisplay = escapeHtml(l.client_device || 'Unknown');
      const targetDisplay = l.room_id
        ? `<strong style="color: var(--accent);">${escapeHtml(l.target_device || 'Workstation')}</strong><br><span style="color: var(--text-faint); font-size: 0.7rem;">${escapeHtml(l.room_id)} (${escapeHtml(l.target_os || 'Win')})</span>`
        : '<span style="color: var(--text-faint);">--</span>';
      const detailsHtml = formatAuditDetails(l.action, l.details);

      return `
        <tr>
          <td style="color: var(--text-muted); font-size: 0.75rem;">${timeStr}</td>
          <td>${actionBadge}</td>
          <td>
            <strong style="color: var(--text);">${userDisplay}</strong>
            <div style="font-size: 0.7rem; color: var(--accent); font-family: var(--font-mono);">${ipDisplay}</div>
            <div style="font-size: 0.68rem; color: var(--text-muted);">${deviceDisplay}</div>
          </td>
          <td>${targetDisplay}</td>
          <td style="font-size: 0.75rem; word-break: break-all;">${detailsHtml}</td>
        </tr>
      `;
    }).join('');
  }

  if (btnRefreshAudit) {
    btnRefreshAudit.addEventListener('click', () => {
      loadAuditLogs();
      showToast(t('audit.refreshed'), 'info');
    });
  }

  if (btnExportAuditCsv) {
    btnExportAuditCsv.addEventListener('click', () => {
      const action = auditActionFilter ? auditActionFilter.value : 'all';
      const search = auditSearchInput ? auditSearchInput.value.trim() : '';
      const params = new URLSearchParams({ format: 'csv' });
      if (action && action !== 'all') params.set('action', action);
      if (search) params.set('search', search);

      const downloadUrl = `/api/audit-logs/export?${params.toString()}`;
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = `meikova-relay-audit-logs-${Date.now()}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      showToast(t('audit.exporting'), 'success');
    });
  }

  if (btnAuditPrev) {
    btnAuditPrev.addEventListener('click', () => {
      if (auditPage > 0) {
        auditPage--;
        loadAuditLogs();
      }
    });
  }

  if (btnAuditNext) {
    btnAuditNext.addEventListener('click', () => {
      auditPage++;
      loadAuditLogs();
    });
  }

  if (auditActionFilter) {
    auditActionFilter.addEventListener('change', () => {
      auditPage = 0;
      loadAuditLogs();
    });
  }

  if (auditSearchInput) {
    auditSearchInput.addEventListener('input', () => {
      clearTimeout(auditSearchDebounce);
      auditSearchDebounce = setTimeout(() => {
        auditPage = 0;
        loadAuditLogs();
      }, 300);
    });
  }

  // -------------------------------------------------------------------------
  // Meikova Relay: Multiplatform Native Apps Download Modal & Tab Switcher
  // -------------------------------------------------------------------------
  const btnNavDownloadApps = document.getElementById('btnNavDownloadApps');
  const modalDownloadApps = document.getElementById('modalDownloadApps');
  const btnCloseDownloadApps = document.getElementById('btnCloseDownloadApps');
  const tabBtnHost = document.getElementById('tabBtnHost');
  const tabBtnClient = document.getElementById('tabBtnClient');
  const dlTabPaneHost = document.getElementById('dlTabPaneHost');
  const dlTabPaneClient = document.getElementById('dlTabPaneClient');
  const btnCopyHostCmd = document.getElementById('btnCopyHostCmd');
  const btnCopyHostServerUrl = document.getElementById('btnCopyHostServerUrl');
  const btnCopyClientGatewayUrl = document.getElementById('btnCopyClientGatewayUrl');
  const relayHostServerIp = document.getElementById('relayHostServerIp');
  const relayClientGatewayIp = document.getElementById('relayClientGatewayIp');
  const relayClientQr = document.getElementById('relay-client-qr');
  const relayClientLink = document.getElementById('relay-client-link');
  const btnPwaInstallRelay = document.getElementById('btnPwaInstallRelay');
  const pwaBadgeRelay = document.getElementById('pwaBadgeRelay');
  const pwaDescRelay = document.getElementById('pwaDescRelay');

  function setRelayViewerPlatformTab(platform) {
    document.querySelectorAll('.relay-viewer-platform-tab').forEach((b) => {
      const isActive = b.getAttribute('data-viewer-platform') === platform;
      b.classList.toggle('is-active', isActive);
      b.classList.toggle('on', isActive);
      b.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    document.querySelectorAll('.relay-viewer-platform-pane').forEach((p) => {
      p.classList.toggle('is-active', p.getAttribute('data-viewer-pane') === platform);
    });
    const pTabs = document.querySelector('.platform-tabs');
    if (pTabs) placeIndicator(pTabs);
  }

  document.querySelectorAll('.relay-viewer-platform-tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      const platform = tabBtn.getAttribute('data-viewer-platform');
      if (platform) setRelayViewerPlatformTab(platform);
    });
  });

  // --- DOWNLOAD MODAL ADVANCED CONFIGURATOR (Requirement 9) ---
  const swDownloadAdvanced = document.getElementById('swDownloadAdvanced');
  const dlAdvancedConfigPanel = document.getElementById('dlAdvancedConfigPanel');

  function buildAdvancedDownloadParams(accountName, userId, relayWs, baseUrl) {
    const fullUrl = buildHostDownloadUrl('custom-config.json', {
      baseUrl: baseUrl,
      account: accountName,
      userId: userId,
      relay: relayWs
    });
    const urlObj = new URL(fullUrl, window.location.origin);
    const cfgLink = document.getElementById('linkDownloadCustomConfigJson');
    if (cfgLink) {
      cfgLink.href = fullUrl;
    }
    return urlObj.searchParams.toString();
  }

  swDownloadAdvanced?.addEventListener('change', () => {
    dlAdvancedConfigPanel?.classList.toggle('hidden', !swDownloadAdvanced.checked);
    updateRelayModalData().catch(() => {});
  });

  dlAdvancedConfigPanel?.querySelectorAll('input, select').forEach(el => {
    el.addEventListener('input', () => updateRelayModalData().catch(() => {}));
    el.addEventListener('change', () => updateRelayModalData().catch(() => {}));
  });

  async function updateRelayModalData() {
    const currentOrigin = window.location.origin;
    const hostname = window.location.hostname;
    const isTailscale = hostname.startsWith('100.');
    const isHfSpace = hostname.includes('hf.space') || hostname.includes('huggingface.co');
    const isLocal = hostname === 'localhost' || hostname === '127.0.0.1';

    let displayUrl = currentOrigin;

    // On local host (Desktop or dev server), resolve reachable Tailscale/LAN IP from server (matching Harvest & Loop)
    if (isLocal) {
      try {
        const res = await fetch('/api/host-info');
        if (res.ok) {
          const info = await res.json();
          if (info && info.active_url && info.active_url.includes('trycloudflare.com')) {
            displayUrl = info.active_url;
          } else if (info && info.tailscale_url) {
            displayUrl = info.tailscale_url;
          } else if (info && info.lan_url && info.lan_ip !== '127.0.0.1') {
            displayUrl = info.lan_url;
          }
        }
      } catch (_) {}
    }

    const accountName = currentUser ? (currentUser.username || currentUser.email || 'User') : 'User';
    const userId = currentUser ? (currentUser.id || currentUser.userId || '') : '';
    const relayWs = defaultWsUrl || displayUrl.replace(/^http/, 'ws');

    if (relayHostServerIp) relayHostServerIp.textContent = displayUrl;
    if (relayClientGatewayIp) relayClientGatewayIp.textContent = displayUrl;

    const relayHostServerTag = document.getElementById('relayHostServerTag');
    const relayClientGatewayTag = document.getElementById('relayClientGatewayTag');
    let tagKey = 'dl_modal.tag_web';
    if (displayUrl.includes('trycloudflare.com')) tagKey = 'dl_modal.tag_wan';
    else if (isHfSpace) tagKey = null;
    else if (displayUrl.includes('100.') || isTailscale) tagKey = 'dl_modal.tag_tailscale';
    else if (displayUrl.includes('192.168.') || displayUrl.includes('10.') || displayUrl.includes('172.')) tagKey = 'dl_modal.tag_lan';
    else if (isLocal) tagKey = 'dl_modal.tag_local';

    let tagText = tagKey ? (typeof t === 'function' ? t(tagKey) : '') : 'Hugging Face Space';
    if (!tagText) tagText = tagKey ? tagKey : 'Hugging Face Space';

    if (relayHostServerTag) {
      if (tagKey) relayHostServerTag.setAttribute('data-i18n', tagKey);
      else relayHostServerTag.removeAttribute('data-i18n');
      relayHostServerTag.textContent = tagText;
    }
    if (relayClientGatewayTag) {
      if (tagKey) relayClientGatewayTag.setAttribute('data-i18n', tagKey);
      else relayClientGatewayTag.removeAttribute('data-i18n');
      relayClientGatewayTag.textContent = tagText;
    }

    if (relayClientLink) {
      relayClientLink.href = displayUrl;
      relayClientLink.textContent = `${displayUrl} ↗`;
    }

    const scanDesc = document.getElementById('relay-client-scan-desc');
    if (scanDesc) {
      let descKey = 'dl_modal.qr_scan_desc_direct';
      let fallbackText = ' để mở bảng điều khiển từ xa trực tiếp trên điện thoại.';
      if (isHfSpace) {
        descKey = 'dl_modal.qr_scan_desc_hf';
        fallbackText = ' để mở trực tiếp qua Hugging Face Space.';
      } else if (displayUrl.includes('100.') || isTailscale) {
        descKey = 'dl_modal.qr_scan_desc_tailscale';
        fallbackText = ' (qua Tailscale) để mở bảng điều khiển từ xa trên điện thoại.';
      } else if (displayUrl.includes('192.168.') || displayUrl.includes('10.') || displayUrl.includes('172.')) {
        descKey = 'dl_modal.qr_scan_desc_lan';
        fallbackText = ' (cùng mạng Wi-Fi) để mở bảng điều khiển từ xa trên điện thoại.';
      }
      scanDesc.setAttribute('data-i18n', descKey);
      scanDesc.textContent = (typeof t === 'function' && t(descKey)) ? (' ' + t(descKey)) : fallbackText;
    }

    if (relayClientQr) {
      // Zero external QR dependency (OWASP A10 / Air-gapped): server /api/qr renders offline SVG locally
      relayClientQr.src = `/api/qr?data=${encodeURIComponent(displayUrl)}`;
      relayClientQr.onerror = null;
    }

    const setupBatUrl = buildHostDownloadUrl('setup.bat', { baseUrl: displayUrl, account: accountName, userId, relay: relayWs });
    const linkDownloadSetupBat = document.getElementById('linkDownloadSetupBat');
    if (linkDownloadSetupBat) {
      linkDownloadSetupBat.href = setupBatUrl;
    }

    const btnCopyHostCmd = document.getElementById('btnCopyHostCmd');
    if (btnCopyHostCmd) {
      const irmCmd = `irm ${setupBatUrl} | iex`;
      btnCopyHostCmd.setAttribute('data-cmd', irmCmd);
      const codeTag = btnCopyHostCmd.closest('.dl-cmd-box')?.querySelector('code');
      if (codeTag) codeTag.textContent = irmCmd;
    }

    const setupLinuxUrl = buildHostDownloadUrl('setup-linux.sh', { baseUrl: displayUrl, account: accountName, userId, relay: relayWs });
    const linkDownloadSetupLinux = document.getElementById('linkDownloadSetupLinux');
    if (linkDownloadSetupLinux) {
      linkDownloadSetupLinux.href = setupLinuxUrl;
    }

    const setupMacUrl = buildHostDownloadUrl('setup-macos.sh', { baseUrl: displayUrl, account: accountName, userId, relay: relayWs });
    const linkDownloadSetupMac = document.getElementById('linkDownloadSetupMac');
    if (linkDownloadSetupMac) {
      linkDownloadSetupMac.href = setupMacUrl;
    }

    buildAdvancedDownloadParams(accountName, userId, relayWs, displayUrl);

    // Winget CLI command toggle between Host and Client & copy on click
    const txtWingetRelayCmd = document.getElementById('txtWingetRelayCmd');
    const btnCopyWingetRelay = document.getElementById('btnCopyWingetRelay');

    if (tabBtnHost && tabBtnClient && txtWingetRelayCmd && !txtWingetRelayCmd.dataset.initialized) {
      txtWingetRelayCmd.dataset.initialized = 'true';
      tabBtnHost.addEventListener('click', () => {
        txtWingetRelayCmd.textContent = 'winget install Meikova.Relay.Host';
      });
      tabBtnClient.addEventListener('click', () => {
        txtWingetRelayCmd.textContent = 'winget install Meikova.Relay.Client';
      });
    }

    if (btnCopyWingetRelay && txtWingetRelayCmd && !btnCopyWingetRelay.dataset.initialized) {
      btnCopyWingetRelay.dataset.initialized = 'true';
      btnCopyWingetRelay.addEventListener('click', () => {
        const cmd = txtWingetRelayCmd.textContent.trim();
        copyFeedback(btnCopyWingetRelay, cmd, t('toast.copy_winget_success'));
      });
    }

    // Auto-detect viewer device
    const ua = navigator.userAgent || '';
    let targetPlatform = 'desktop';
    if (/iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
      targetPlatform = 'ios';
    } else if (/Android/.test(ua)) {
      targetPlatform = 'android';
    }
    setRelayViewerPlatformTab(targetPlatform);
  }

  const copyFeedback = async (btn, text, successMsg) => {
    try {
      await navigator.clipboard.writeText(text);
      if (typeof showToast === 'function') {
        showToast(successMsg, 'success');
      }
      if (btn) {
        const orig = btn.innerHTML;
        btn.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg><span>${t('common.copied')}</span>`;
        setTimeout(() => { btn.innerHTML = orig; }, 2000);
      }
    } catch {
      const input = document.createElement('textarea');
      input.value = text;
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      document.body.removeChild(input);
      if (typeof showToast === 'function') {
        showToast(successMsg, 'success');
      }
    }
  };

  if (btnCopyHostServerUrl) {
    btnCopyHostServerUrl.addEventListener('click', () => {
      copyFeedback(btnCopyHostServerUrl, window.location.origin, t('toast.copy_server_success'));
    });
  }

  if (btnCopyClientGatewayUrl) {
    btnCopyClientGatewayUrl.addEventListener('click', () => {
      copyFeedback(btnCopyClientGatewayUrl, window.location.origin, t('toast.copy_gateway_success'));
    });
  }

  let relayPwaPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    relayPwaPrompt = e;
    if (pwaBadgeRelay) pwaBadgeRelay.textContent = '1-CLICK';
    if (pwaDescRelay) pwaDescRelay.textContent = 'Cài đặt ngay';
  });

  window.addEventListener('appinstalled', () => {
    relayPwaPrompt = null;
    if (pwaBadgeRelay) pwaBadgeRelay.textContent = 'INSTALLED';
    if (pwaDescRelay) pwaDescRelay.textContent = 'Đã cài làm App';
  });

  if (btnNavDownloadApps && modalDownloadApps) {
    const openDownloadModal = () => {
      updateRelayModalData();
      modalDownloadApps.classList.remove('hidden');
      const dlSeg = document.getElementById('dlTabSegment');
      if (dlSeg) {
        requestAnimationFrame(() => placeIndicator(dlSeg));
        setTimeout(() => placeIndicator(dlSeg), 60);
      }
      const pTabs = document.querySelector('.platform-tabs');
      if (pTabs) {
        requestAnimationFrame(() => placeIndicator(pTabs));
        setTimeout(() => placeIndicator(pTabs), 60);
      }
    };
    const closeDownloadModal = () => {
      modalDownloadApps.classList.add('hidden');
    };

    btnNavDownloadApps.addEventListener('click', openDownloadModal);
    if (btnCloseDownloadApps) {
      btnCloseDownloadApps.addEventListener('click', closeDownloadModal);
    }

    modalDownloadApps.addEventListener('click', (e) => {
      if (e.target === modalDownloadApps) {
        closeDownloadModal();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modalDownloadApps.classList.contains('hidden')) {
        closeDownloadModal();
      }
    });
  }

  // Switch tabs between Host and Client
  if (tabBtnHost && tabBtnClient && dlTabPaneHost && dlTabPaneClient) {
    const dlSeg = tabBtnHost.closest('.seg');
    tabBtnHost.addEventListener('click', () => {
      tabBtnHost.classList.add('on');
      tabBtnClient.classList.remove('on');
      tabBtnHost.setAttribute('aria-selected', 'true');
      tabBtnClient.setAttribute('aria-selected', 'false');
      dlTabPaneHost.classList.remove('hidden');
      dlTabPaneClient.classList.add('hidden');
      if (dlSeg) placeIndicator(dlSeg);
    });

    tabBtnClient.addEventListener('click', () => {
      tabBtnClient.classList.add('on');
      tabBtnHost.classList.remove('on');
      tabBtnClient.setAttribute('aria-selected', 'true');
      tabBtnHost.setAttribute('aria-selected', 'false');
      dlTabPaneClient.classList.remove('hidden');
      dlTabPaneHost.classList.add('hidden');
      if (dlSeg) placeIndicator(dlSeg);
      const activePlatformBtn = dlTabPaneClient.querySelector('.platform-tab.is-active, .platform-tab.on');
      const platform = activePlatformBtn?.getAttribute('data-viewer-platform') || 'desktop';
      setRelayViewerPlatformTab(platform);
    });
  }

  // Copy 1-liner command
  if (btnCopyHostCmd) {
    btnCopyHostCmd.addEventListener('click', () => {
      const accountName = currentUser ? (currentUser.username || currentUser.email || 'User') : 'User';
      const userId = currentUser ? (currentUser.id || currentUser.userId || '') : '';
      const relayWs = defaultWsUrl || window.location.origin.replace(/^http/, 'ws');
      const setupBatUrl = buildHostDownloadUrl('setup.bat', { account: accountName, userId: userId, relay: relayWs });
      const cmd = btnCopyHostCmd.getAttribute('data-cmd') || `irm "${setupBatUrl}" | iex`;
      copyFeedback(btnCopyHostCmd, cmd, t('toast.copy_host_cmd_success'));
    });
  }

  // PWA install click
  if (btnPwaInstallRelay) {
    btnPwaInstallRelay.addEventListener('click', async () => {
      if (relayPwaPrompt) {
        relayPwaPrompt.prompt();
        const choice = await relayPwaPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          relayPwaPrompt = null;
        }
      } else {
        await showAlertModal({
          title: 'Cài đặt Web App (PWA)',
          message: 'Để cài đặt Meikova Relay làm Web App (PWA):\n\n• Trên Chrome/Edge (Desktop): Nhấn biểu tượng Cài đặt (+) trên thanh địa chỉ URL.\n• Trên iPhone/Safari: Bấm nút Chia sẻ (Share) -> chọn "Thêm vào MH chính" (Add to Home Screen).\n• Trên Android: Bấm menu 3 chấm -> chọn "Cài đặt ứng dụng".',
          okText: t('dialog.btn_ok') || 'Đã hiểu'
        });
      }
    });
  }

  // Initial sync of download modal state with current host/domain
  try { updateRelayModalData().catch(() => {}); } catch (_) {}


  // --- CLOUDFLARE QUICK TUNNEL CONTROLLER ---
  function initTunnelController() {
    const btnNavTunnel = document.getElementById('btnNavTunnel');
    const navTunnelDot = document.getElementById('navTunnelDot');
    const modalTunnel = document.getElementById('modalTunnel');
    const btnCloseTunnelModal = document.getElementById('btnCloseTunnelModal');
    const btnToggleTunnel = document.getElementById('btnToggleTunnel');
    const btnToggleTunnelText = document.getElementById('btnToggleTunnelText');
    const tunnelStatusText = document.getElementById('tunnelStatusText');
    const tunnelStatusDetail = document.getElementById('tunnelStatusDetail');
    const tunnelStatusBadgeDot = document.getElementById('tunnelStatusBadgeDot');
    const tunnelActiveBox = document.getElementById('tunnelActiveBox');
    const tunnelUrlInput = document.getElementById('tunnelUrlInput');
    const btnCopyTunnelUrl = document.getElementById('btnCopyTunnelUrl');
    const tunnelQrImg = document.getElementById('tunnelQrImg');
    const tunnelNotInstalledBox = document.getElementById('tunnelNotInstalledBox');
    const tunnelInstallCmd = document.getElementById('tunnelInstallCmd');
    const btnCopyTunnelInstallCmd = document.getElementById('btnCopyTunnelInstallCmd');
    const tunnelEdgeBox = document.getElementById('tunnelEdgeBox');
    const tunnelEdgeColoText = document.getElementById('tunnelEdgeColoText');
    const tunnelLatencyText = document.getElementById('tunnelLatencyText');
    const tunnelLatencyDot = document.getElementById('tunnelLatencyDot');
    const tunnelRoutingHint = document.getElementById('tunnelRoutingHint');

    if (!btnNavTunnel || !modalTunnel) return;

    let isOperating = false;

    let lastTunnelState = null;
    const ti = (key, fallback) => (typeof t === 'function' ? (t(key) || fallback) : fallback);

    function renderTunnelStatus(st) {
      if (!st) return;
      lastTunnelState = st;
      if (st.running && st.url) {
        btnNavTunnel.classList.add('is-active');
        if (navTunnelDot) navTunnelDot.className = 'status-dot tunnel-dot tunnel-dot--running';
        if (tunnelStatusBadgeDot) tunnelStatusBadgeDot.className = 'status-dot tunnel-dot tunnel-dot--running';
        if (tunnelStatusText) tunnelStatusText.textContent = ti('tunnel.status_running', 'Đang chạy');
        if (tunnelStatusDetail) tunnelStatusDetail.textContent = '';
        if (btnToggleTunnelText) btnToggleTunnelText.textContent = ti('tunnel.action_stop', 'Tắt');
        if (btnToggleTunnel) {
          btnToggleTunnel.classList.add('is-running');
          btnToggleTunnel.disabled = false;
        }
        if (tunnelActiveBox) tunnelActiveBox.classList.remove('hidden');
        if (tunnelUrlInput) tunnelUrlInput.value = st.url;
        if (tunnelQrImg) tunnelQrImg.src = '/api/qr?data=' + encodeURIComponent(st.url);
        if (tunnelNotInstalledBox) tunnelNotInstalledBox.classList.add('hidden');
        if (tunnelEdgeBox) tunnelEdgeBox.classList.remove('hidden');
        if (tunnelRoutingHint) tunnelRoutingHint.style.display = 'block';
        if (tunnelEdgeColoText) {
          if (st.edgeLocation && st.edgeColo) {
            tunnelEdgeColoText.textContent = `${st.edgeLocation} (${st.edgeColo})`;
          } else if (st.edgeColo) {
            tunnelEdgeColoText.textContent = st.edgeColo;
          } else {
            tunnelEdgeColoText.textContent = ti('tunnel.edge_detecting', 'Đang nhận diện...');
          }
        }
        if (tunnelLatencyText) {
          if (typeof st.latencyMs === 'number' && st.latencyMs > 0) {
            tunnelLatencyText.textContent = `${st.latencyMs} ms`;
            if (tunnelLatencyDot) {
              if (st.latencyMs < 60) {
                tunnelLatencyDot.style.background = 'var(--accent)';
              } else if (st.latencyMs < 120) {
                tunnelLatencyDot.style.background = '#F59E0B';
              } else {
                tunnelLatencyDot.style.background = '#EF4444';
              }
            }
          } else {
            tunnelLatencyText.textContent = '-- ms';
            if (tunnelLatencyDot) tunnelLatencyDot.style.background = 'var(--accent)';
          }
        }
        if (!st.edgeColo || !st.latencyMs) {
          clearTimeout(window._tunnelColoRetryTimer);
          window._tunnelColoRetryTimer = setTimeout(fetchTunnelStatus, 800);
        } else {
          clearTimeout(window._tunnelColoRetryTimer);
        }
      } else if (st.status === 'starting') {
        if (navTunnelDot) navTunnelDot.className = 'status-dot tunnel-dot tunnel-dot--starting';
        if (tunnelStatusBadgeDot) tunnelStatusBadgeDot.className = 'status-dot tunnel-dot tunnel-dot--starting';
        if (tunnelStatusText) tunnelStatusText.textContent = ti('tunnel.status_starting', 'Đang kết nối...');
        if (tunnelStatusDetail) tunnelStatusDetail.textContent = '';
        if (btnToggleTunnelText) btnToggleTunnelText.textContent = ti('tunnel.action_connecting', 'Đang bật...');
        if (btnToggleTunnel) btnToggleTunnel.disabled = true;
      } else {
        btnNavTunnel.classList.remove('is-active');
        if (navTunnelDot) navTunnelDot.className = 'status-dot tunnel-dot tunnel-dot--idle';
        if (tunnelStatusBadgeDot) {
          tunnelStatusBadgeDot.className = st.status === 'failed' ? 'status-dot tunnel-dot tunnel-dot--failed' : 'status-dot tunnel-dot tunnel-dot--idle';
        }
        if (tunnelStatusText) tunnelStatusText.textContent = st.status === 'failed' ? ti('tunnel.status_failed', 'Lỗi') : ti('tunnel.status_idle', 'Đang tắt');
        if (tunnelStatusDetail) tunnelStatusDetail.textContent = st.error || '';
        if (btnToggleTunnelText) btnToggleTunnelText.textContent = ti('tunnel.action_start', 'Bật');
        if (btnToggleTunnel) {
          btnToggleTunnel.classList.remove('is-running');
          btnToggleTunnel.disabled = false;
        }
        if (tunnelActiveBox) tunnelActiveBox.classList.add('hidden');
        if (tunnelEdgeBox) tunnelEdgeBox.classList.add('hidden');
        if (tunnelRoutingHint) tunnelRoutingHint.style.display = 'none';
        if (tunnelEdgeColoText) tunnelEdgeColoText.textContent = '---';
        if (tunnelLatencyText) tunnelLatencyText.textContent = '-- ms';

        if (!st.installed && tunnelNotInstalledBox) {
          tunnelNotInstalledBox.classList.remove('hidden');
          if (tunnelInstallCmd && st.installCommand) tunnelInstallCmd.textContent = st.installCommand;
        } else if (tunnelNotInstalledBox) {
          tunnelNotInstalledBox.classList.add('hidden');
        }
      }
      const btnRestartTunnelEl = document.getElementById('btnRestartTunnel');
      if (btnRestartTunnelEl) {
        btnRestartTunnelEl.classList.toggle('hidden', !st.running);
      }
    }

    async function fetchTunnelStatus() {
      try {
        const res = await fetch('/api/tunnel/status');
        if (res.ok) {
          const st = await res.json();
          renderTunnelStatus(st);
        }
      } catch (_) {}
    }

    function getTunnelRequestPayload() {
      const protocol = document.getElementById('selTunnelProtocol')?.value || 'http2';
      const ipVersion = document.getElementById('selTunnelIpVersion')?.value || 'auto';
      const token = (document.getElementById('inpTunnelToken')?.value || '').trim();
      const hostname = (document.getElementById('inpTunnelHostname')?.value || '').trim();
      const body = { protocol, ipVersion };
      if (token) body.token = token;
      if (hostname) body.hostname = hostname;
      return body;
    }

    async function operateTunnel(endpoint) {
      if (isOperating) return;
      isOperating = true;
      if (btnToggleTunnel) btnToggleTunnel.disabled = true;
      const btnRestartTunnelEl = document.getElementById('btnRestartTunnel');
      if (btnRestartTunnelEl) btnRestartTunnelEl.disabled = true;
      if (btnToggleTunnelText) btnToggleTunnelText.textContent = ti('tunnel.action_processing', 'Đang xử lý...');

      try {
        const headers = { 'Content-Type': 'application/json' };
        if (typeof sessionToken === 'string' && sessionToken) {
          headers['Authorization'] = `Bearer ${sessionToken}`;
        }
        const res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(getTunnelRequestPayload())
        });
        const data = await res.json();
        if (res.ok && data.ok) {
          renderTunnelStatus(data);
          if (endpoint === '/api/tunnel/restart') {
            showToast(t('toast.tunnel_restarted') || 'Đã khởi động lại Cloudflare Tunnel.', 'success');
          } else if (data.running) {
            showToast(t('toast.tunnel_started'), 'success');
            if (!data.edgeColo || !data.latencyMs) {
              setTimeout(fetchTunnelStatus, 600);
            }
          } else {
            showToast(t('toast.tunnel_stopped'), 'info');
          }
          try { updateRelayModalData(); } catch (_) {}
        } else {
          showToast(data.error || t('toast.tunnel_failed'), 'error');
          fetchTunnelStatus();
        }
      } catch (err) {
        showToast(t('toast.tunnel_net_error', { error: err.message }), 'error');
        fetchTunnelStatus();
      } finally {
        isOperating = false;
        if (btnToggleTunnel) btnToggleTunnel.disabled = false;
        if (btnRestartTunnelEl) btnRestartTunnelEl.disabled = false;
      }
    }

    async function toggleTunnel() {
      return operateTunnel('/api/tunnel/toggle');
    }

    btnNavTunnel.addEventListener('click', () => {
      fetchTunnelStatus();
      modalTunnel.classList.remove('hidden');
    });

    if (btnCloseTunnelModal) {
      btnCloseTunnelModal.addEventListener('click', () => {
        modalTunnel.classList.add('hidden');
      });
    }

    modalTunnel.addEventListener('click', (e) => {
      if (e.target === modalTunnel) {
        modalTunnel.classList.add('hidden');
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modalTunnel.classList.contains('hidden')) {
        modalTunnel.classList.add('hidden');
      }
    });

    if (btnToggleTunnel) {
      btnToggleTunnel.addEventListener('click', toggleTunnel);
    }
    document.getElementById('btnRestartTunnel')?.addEventListener('click', () => operateTunnel('/api/tunnel/restart'));

    if (btnCopyTunnelUrl && tunnelUrlInput) {
      btnCopyTunnelUrl.addEventListener('click', async () => {
        if (!tunnelUrlInput.value) return;
        try {
          await navigator.clipboard.writeText(tunnelUrlInput.value);
          showToast(t('toast.tunnel_copied'), 'success');
        } catch (_) {
          tunnelUrlInput.select();
          document.execCommand('copy');
          showToast(t('toast.link_copied'), 'success');
        }
      });
    }

    if (btnCopyTunnelInstallCmd && tunnelInstallCmd) {
      btnCopyTunnelInstallCmd.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(tunnelInstallCmd.textContent.trim());
          showToast(t('toast.tunnel_cmd_copied'), 'success');
        } catch (_) {}
      });
    }

    window.onTunnelUpdate = (st) => {
      renderTunnelStatus(st);
      try { updateRelayModalData(); } catch (_) {}
    };

    window.addEventListener('meikova-lang-changed', () => {
      if (lastTunnelState) renderTunnelStatus(lastTunnelState);
    });

    // Initial background check
    fetchTunnelStatus();
  }


  // --- ADMIN-GATED DECK GROUP & REMOTE HOST CONFIGURATOR (Requirements 3, 4, 5, 6, 9, 10, 11, 12, 19) ---
  let hostIsAdmin = true;
  let currentHostConfigState = {};

  function recordClientAudit(action, details = {}) {
    if (!authToken) return;
    fetch('/api/audit-logs/record', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${authToken}`
      },
      body: JSON.stringify({
        action,
        roomId: currentRoom || currentRoomId || '',
        details
      })
    }).catch(() => {});
  }

  let hostIsSystem = false;
  let hostCapabilities = {};

  function updateHostAdminGroupUI(isAdmin, configObj = null, capMeta = null) {
    hostIsAdmin = Boolean(isAdmin);
    if (capMeta && typeof capMeta === 'object') {
      if (capMeta.is_system !== undefined) hostIsSystem = Boolean(capMeta.is_system);
      hostCapabilities = { ...hostCapabilities, ...capMeta };
      if (capMeta.os_info) {
        const osNameEl = document.getElementById('taskHostOsName');
        const osArchEl = document.getElementById('taskHostOsArch');
        if (osNameEl) osNameEl.textContent = String(capMeta.os_info);
        if (osArchEl) osArchEl.textContent = String(capMeta.os_platform || 'Workstation');
      }
    }
    if (configObj && typeof configObj === 'object') {
      currentHostConfigState = { ...currentHostConfigState, ...configObj };
    }

    const badge = document.getElementById('badgeHostAdminStatus');
    const banner = document.getElementById('deckAdminDisabledBanner');
    const adminGroup = document.getElementById('deckAdminGroup');

    if (badge) {
      if (hostIsSystem) {
        badge.className = 'proto-status-pill ready';
        badge.textContent = 'SYSTEM: FULL';
      } else if (hostIsAdmin) {
        badge.className = 'proto-status-pill ready';
        badge.textContent = 'ADMIN: ACTIVE';
      } else {
        badge.className = 'proto-status-pill closed';
        badge.textContent = 'STANDARD USER';
      }
    }
    if (banner) {
      banner.classList.toggle('hidden', hostIsAdmin);
    }
    if (adminGroup) {
      adminGroup.classList.toggle('is-non-admin', !hostIsAdmin);
    }

    document.querySelectorAll('.admin-gated-btn, [data-requires-admin="true"]').forEach(btn => {
      let supported = true;
      if (btn.id === 'btnDropdownBlockInput' && hostCapabilities.supports_block_input === false) supported = false;
      if (btn.id === 'btnDropdownCurtain' && hostCapabilities.supports_privacy_curtain === false) supported = false;
      btn.disabled = !hostIsAdmin || !supported;
      btn.classList.toggle('admin-disabled', !hostIsAdmin || !supported);
    });

    // Sync Remote Host Config Modal fields
    const swAdmin = document.getElementById('swRemoteHostAdmin');
    if (swAdmin) swAdmin.checked = hostIsAdmin;
    if (currentHostConfigState) {
      const chkAuto = document.getElementById('chkHostAutostart');
      const chkSleep = document.getElementById('chkHostAntiSleep');
      const chkStealth = document.getElementById('chkHostStealth');
      const chkSvc = document.getElementById('chkHostService247');
      const chkBlk = document.getElementById('chkHostBlockInput');
      const chkCur = document.getElementById('chkHostCurtain');
      const chkWake = document.getElementById('chkHostAutoWake');
      const inpWake = document.getElementById('inpHostWakeTime');

      if (chkAuto && currentHostConfigState.autostart !== undefined) chkAuto.checked = Boolean(currentHostConfigState.autostart);
      const keepAwakeVal = currentHostConfigState.keep_awake ?? currentHostConfigState.anti_sleep;
      if (chkSleep && keepAwakeVal !== undefined) chkSleep.checked = Boolean(keepAwakeVal);
      if (chkStealth && currentHostConfigState.stealth_mode !== undefined) chkStealth.checked = Boolean(currentHostConfigState.stealth_mode);
      const selStream = document.getElementById('selHostStreamMode');
      if (selStream && currentHostConfigState.stream_mode) {
        selStream.value = currentHostConfigState.stream_mode;
        updateStreamModeUI(currentHostConfigState.stream_mode);
      }
      const chkAl = document.getElementById('chkHostAutoLock');
      if (chkAl && currentHostConfigState.auto_lock_on_disconnect !== undefined) {
        isAutoLockDisconnectEnabled = Boolean(currentHostConfigState.auto_lock_on_disconnect);
        chkAl.checked = isAutoLockDisconnectEnabled;
        document.getElementById('badgeAutoLockActive')?.classList.toggle('hidden', !isAutoLockDisconnectEnabled);
      }
      const chkIdle = document.getElementById('chkHostIdleSaver');
      if (chkIdle && currentHostConfigState.idle_fps_saver !== undefined) {
        isIdleFpsSaverEnabled = Boolean(currentHostConfigState.idle_fps_saver);
        chkIdle.checked = isIdleFpsSaverEnabled;
      }
      const selCf = document.getElementById('selHostColorFilter');
      if (selCf && currentHostConfigState.color_filter) {
        selCf.value = currentHostConfigState.color_filter;
        updateColorFilterUI(currentHostConfigState.color_filter);
      }
      const chkDpi = document.getElementById('chkHostDpiAware');
      if (chkDpi && (currentHostConfigState.dpi_aware !== undefined || currentHostConfigState.dpiAware !== undefined)) {
        chkDpi.checked = Boolean(currentHostConfigState.dpi_aware ?? currentHostConfigState.dpiAware);
      }
      const chkUpdate = document.getElementById('chkHostAutoUpdate');
      if (chkUpdate && (currentHostConfigState.auto_update !== undefined || currentHostConfigState.autoUpdate !== undefined)) {
        chkUpdate.checked = Boolean(currentHostConfigState.auto_update ?? currentHostConfigState.autoUpdate);
      }
      const chkAudio = document.getElementById('chkHostVirtualAudio');
      if (chkAudio && (currentHostConfigState.virtual_audio !== undefined || currentHostConfigState.virtualAudio !== undefined)) {
        chkAudio.checked = Boolean(currentHostConfigState.virtual_audio ?? currentHostConfigState.virtualAudio);
      }
      const chkImgClip = document.getElementById('chkHostImageClipboard');
      if (chkImgClip && (currentHostConfigState.image_clipboard !== undefined || currentHostConfigState.imageClipboard !== undefined)) {
        chkImgClip.checked = Boolean(currentHostConfigState.image_clipboard ?? currentHostConfigState.imageClipboard);
      }
      const chkNetQos = document.getElementById('chkHostNetworkQos');
      const selQosLvl = document.getElementById('selHostQosLevel');
      const txtQosStatus = document.getElementById('txtHostQosStatus');
      const nqEnabled = currentHostConfigState.network_qos !== undefined ? Boolean(currentHostConfigState.network_qos) : true;
      const nqLevel = String(currentHostConfigState.qos_priority_level || (nqEnabled ? 'max' : 'off')).toLowerCase();
      if (chkNetQos) chkNetQos.checked = nqEnabled && nqLevel !== 'off';
      if (selQosLvl && ['max', 'balanced', 'off'].includes(nqLevel)) {
        selQosLvl.value = nqEnabled ? nqLevel : 'off';
      }
      if (txtQosStatus && currentHostConfigState.qos_status && currentHostConfigState.qos_status.dscp_label) {
        const qs = currentHostConfigState.qos_status;
        const badges = [qs.dscp_label];
        if (qs.qwave_active) badges.push('qWave');
        if (qs.policy_applied) badges.push('Policy QoS');
        if (qs.process_priority && qs.process_priority !== 'NORMAL') badges.push(qs.process_priority);
        txtQosStatus.textContent = badges.join(' · ');
      }
      const svcVal = currentHostConfigState.service_mode ?? currentHostConfigState.run_as_service;
      if (chkSvc && svcVal !== undefined) chkSvc.checked = Boolean(svcVal);
      if (chkBlk && currentHostConfigState.block_input !== undefined) chkBlk.checked = Boolean(currentHostConfigState.block_input);
      if (chkCur && currentHostConfigState.privacy_curtain !== undefined) chkCur.checked = Boolean(currentHostConfigState.privacy_curtain);
      if (chkWake && currentHostConfigState.auto_wakeup !== undefined) chkWake.checked = Boolean(currentHostConfigState.auto_wakeup);
      if (inpWake && currentHostConfigState.auto_wakeup_time) inpWake.value = String(currentHostConfigState.auto_wakeup_time);
    }
  }

  // Unconnected Screen Guard Buttons (Requirement 19)
  document.getElementById('btnGuardSelectDevice')?.addEventListener('click', () => {
    switchView(authToken ? 'dashboard' : 'landing', true);
  });
  document.getElementById('btnGuardQuickConnect')?.addEventListener('click', () => {
    quickConnectModal?.classList.remove('hidden');
  });

  // Hotkey Navigation for Unconnected Guard ([D] Workstations, [K] Quick Connect)
  document.addEventListener('keydown', (e) => {
    const guardOverlay = document.getElementById('unconnectedScreenGuard');
    if (!guardOverlay || guardOverlay.classList.contains('hidden') || currentView !== 'remote') return;
    const tag = document.activeElement?.tagName?.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || document.activeElement?.isContentEditable) return;
    if (e.key === 'd' || e.key === 'D') {
      e.preventDefault();
      switchView(authToken ? 'dashboard' : 'landing', true);
    } else if (e.key === 'k' || e.key === 'K') {
      e.preventDefault();
      quickConnectModal?.classList.remove('hidden');
    }
  });

  // Request UAC Elevation from Deck or Remote Host Config Modal
  document.getElementById('btnRequestHostAdmin')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    ws.send(JSON.stringify({ type: 'request_admin_elevation' }));
    recordClientAudit('ADMIN_ELEVATION_REQUEST', { source: 'deck_banner' });
    showToast(t('toast.uac_sent_target'), 'info');
  });

  
  // Unified Host Config Modal Tabs
  const hostConfigTabsSeg = document.getElementById('hostConfigTabsSeg');
  const hostSegBtns = document.querySelectorAll('#hostConfigTabsSeg button');
  const hostPanes = {
    power: document.getElementById('hostPanePower'),
    system: document.getElementById('hostPaneSystem')
  };

  hostSegBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const targetTab = btn.getAttribute('data-host-tab');
      hostSegBtns.forEach(b => {
        const isMatch = b === btn;
        b.classList.toggle('on', isMatch);
        b.classList.toggle('active', isMatch);
        b.setAttribute('aria-selected', isMatch ? 'true' : 'false');
      });
      Object.entries(hostPanes).forEach(([tabName, pane]) => {
        pane?.classList.toggle('hidden', tabName !== targetTab);
      });
      if (hostConfigTabsSeg) placeIndicator(hostConfigTabsSeg);
    });
  });

  // Emergency Unstick inside Host Config Modal & on Floating Deck
  function triggerEmergencyUnstick() {
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    ws.send(JSON.stringify({ type: 'emergency_unstick' }));
    showToast(t('toast.unstick_sent') || 'Đang giải phóng toàn bộ phím kẹt...', 'info');
  }

  document.getElementById('btnUnstickInputsModal')?.addEventListener('click', triggerEmergencyUnstick);
  document.getElementById('btnEmergencyUnstick')?.addEventListener('click', triggerEmergencyUnstick);
  document.getElementById('btnUnstickInputs')?.addEventListener('click', triggerEmergencyUnstick);

  // Remote Unlock Screen inside Host Config Modal
  document.getElementById('btnExecuteUnlockWorkstation')?.addEventListener('click', () => {
    const pwd = document.getElementById('inpUnlockWorkstationPwd')?.value || '';
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    sendFastControl({ type: 'unlock_workstation', password: pwd });
    showToast(t('toast.unlock_sent') || 'Đang gửi phím mở khóa Winlogon...', 'info');
  });

  // Clicking deck telemetry badge opens Unified Host Config Modal
  function openHostConfigFromTelemetry() {
    if (isConnected && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'get_host_config' }));
    }
    document.getElementById('modalRemoteHostConfig')?.classList.remove('hidden');
    const hSeg = document.getElementById('hostConfigTabsSeg');
    if (hSeg) { requestAnimationFrame(() => placeIndicator(hSeg)); setTimeout(() => placeIndicator(hSeg), 60); }
  }
  document.getElementById('badgeTelemetry')?.addEventListener('click', openHostConfigFromTelemetry);
  document.getElementById('deckTelemetryHost')?.addEventListener('click', openHostConfigFromTelemetry);

  const modalRemoteHostConfig = document.getElementById('modalRemoteHostConfig');
  
  // Extra Utilities Menu: Emergency Unstick & Unlock Workstation
  document.getElementById('btnDropdownUnstickInputs')?.addEventListener('click', () => {
    moreToolsMenuDropdown?.classList.add('hidden');
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    ws.send(JSON.stringify({ type: 'unstick_inputs' }));
    showToast(t('toast.unstick_sent') || 'Đang giải phóng toàn bộ phím kẹt...', 'info');
  });

  document.getElementById('btnDropdownUnlockWorkstation')?.addEventListener('click', () => {
    moreToolsMenuDropdown?.classList.add('hidden');
    btnMoreToolsMenu?.classList.remove('btn-active');
    openSendPasswordModal('unlock_workstation');
  });

  document.getElementById('btnSecureDesktopElevate')?.addEventListener('click', () => {
    if (isConnected && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'request_admin_elevation' }));
      showToast(t('toast.uac_sent') || 'Đã gửi yêu cầu nâng quyền System Service trên máy trạm.', 'info');
    }
  });

  document.getElementById('btnDropdownRemoteHostConfig')?.addEventListener('click', () => {
    moreToolsMenuDropdown?.classList.add('hidden');
    if (isConnected && ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'get_host_config' }));
    }
    modalRemoteHostConfig?.classList.remove('hidden');
    const hSeg2 = document.getElementById('hostConfigTabsSeg');
    if (hSeg2) { requestAnimationFrame(() => placeIndicator(hSeg2)); setTimeout(() => placeIndicator(hSeg2), 60); }
  });
  document.getElementById('btnCloseRemoteHostConfig')?.addEventListener('click', () => modalRemoteHostConfig?.classList.add('hidden'));
  document.getElementById('btnCancelRemoteHostConfig')?.addEventListener('click', () => modalRemoteHostConfig?.classList.add('hidden'));

  document.getElementById('swRemoteHostAdmin')?.addEventListener('change', (e) => {
    const wantAdmin = e.target.checked;
    if (wantAdmin && !hostIsAdmin) {
      if (isConnected && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'request_admin_elevation' }));
        recordClientAudit('ADMIN_ELEVATION_REQUEST', { source: 'remote_host_config_modal' });
      } else {
        e.target.checked = false;
        showToast(t('toast.not_connected'), 'info');
      }
    }
  });

  document.getElementById('chkHostNetworkQos')?.addEventListener('change', (e) => {
    const sel = document.getElementById('selHostQosLevel');
    if (!sel) return;
    if (!e.target.checked) sel.value = 'off';
    else if (sel.value === 'off') sel.value = 'max';
  });

  document.getElementById('selHostQosLevel')?.addEventListener('change', (e) => {
    const chk = document.getElementById('chkHostNetworkQos');
    if (chk) chk.checked = String(e.target.value || 'max') !== 'off';
  });

  document.getElementById('btnSaveRemoteHostConfig')?.addEventListener('click', () => {
    if (!isConnected || !ws || ws.readyState !== WebSocket.OPEN) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    const streamModeVal = document.getElementById('selHostStreamMode')?.value || currentStreamMode || 'adaptive_vfr';
    const colorFilterVal = document.getElementById('selHostColorFilter')?.value || currentColorFilter || 'normal';
    const autoLockEl = document.getElementById('chkHostAutoLock');
    const autoLockVal = autoLockEl ? Boolean(autoLockEl.checked) : isAutoLockDisconnectEnabled;
    const idleSaverVal = Boolean(document.getElementById('chkHostIdleSaver')?.checked);
    const dpiAwareVal = Boolean(document.getElementById('chkHostDpiAware')?.checked);
    const autoUpdateVal = Boolean(document.getElementById('chkHostAutoUpdate')?.checked);
    const virtualAudioEl = document.getElementById('chkHostVirtualAudio');
    const virtualAudioVal = virtualAudioEl ? Boolean(virtualAudioEl.checked) : Boolean(currentHostConfigState.virtual_audio);
    const imageClipboardVal = Boolean(document.getElementById('chkHostImageClipboard')?.checked);
    const networkQosEl = document.getElementById('chkHostNetworkQos');
    const selQosEl = document.getElementById('selHostQosLevel');
    const networkQosChecked = networkQosEl ? Boolean(networkQosEl.checked) : true;
    let qosLevelVal = selQosEl ? String(selQosEl.value || 'max') : (networkQosChecked ? 'max' : 'off');
    if (!networkQosChecked) qosLevelVal = 'off';
    else if (qosLevelVal === 'off') qosLevelVal = 'max';
    const keepAwakeVal = Boolean(document.getElementById('chkHostAntiSleep')?.checked);
    const permPinRaw = (document.getElementById('inpHostPermPin')?.value || '').trim();

    updateStreamModeUI(streamModeVal);
    updateColorFilterUI(colorFilterVal);
    isAutoLockDisconnectEnabled = autoLockVal;
    isIdleFpsSaverEnabled = idleSaverVal;
    document.getElementById('badgeAutoLockActive')?.classList.toggle('hidden', !autoLockVal);

    const cfgPayload = {
      autostart: Boolean(document.getElementById('chkHostAutostart')?.checked),
      keep_awake: keepAwakeVal,
      anti_sleep: keepAwakeVal,
      stealth_mode: Boolean(document.getElementById('chkHostStealth')?.checked),
      auto_lock_on_disconnect: autoLockVal,
      idle_fps_saver: idleSaverVal,
      stream_mode: streamModeVal,
      color_filter: colorFilterVal,
      dpi_aware: dpiAwareVal,
      auto_update: autoUpdateVal,
      virtual_audio: virtualAudioVal,
      image_clipboard: imageClipboardVal,
      network_qos: qosLevelVal !== 'off',
      qos_priority_level: qosLevelVal
    };
    if (permPinRaw) {
      cfgPayload.perm_pin = permPinRaw;
    }
    if (hostIsAdmin) {
      const svcChecked = Boolean(document.getElementById('chkHostService247')?.checked);
      const blkEl = document.getElementById('chkHostBlockInput');
      const curEl = document.getElementById('chkHostCurtain');
      cfgPayload.service_mode = svcChecked;
      cfgPayload.run_as_service = svcChecked;
      cfgPayload.block_input = blkEl ? Boolean(blkEl.checked) : Boolean(currentHostConfigState.block_input ?? isInputBlocked);
      cfgPayload.privacy_curtain = curEl ? Boolean(curEl.checked) : Boolean(currentHostConfigState.privacy_curtain ?? isCurtainActive);
      cfgPayload.auto_wakeup = Boolean(document.getElementById('chkHostAutoWake')?.checked);
      cfgPayload.auto_wakeup_time = document.getElementById('inpHostWakeTime')?.value || '07:00';
    }
    ws.send(JSON.stringify({
      type: 'set_host_config',
      config: cfgPayload
    }));
    recordClientAudit('HOST_CONFIG_UPDATED', cfgPayload);
    modalRemoteHostConfig?.classList.add('hidden');
  });

  // --- FLEET GROUPING, TAGS & WAKE-ON-LAN (Requirement 10 & 15) ---
  document.querySelectorAll('#fleetGroupPills .fleet-group-pill').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#fleetGroupPills .fleet-group-pill').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      activeFleetGroupFilter = btn.dataset.group || 'all';
      renderDeviceGrid(currentDeviceList);
    });
  });

  const fleetSearchEl = document.getElementById('fleetSearchInput');
  let fleetSearchUserInteracted = false;
  if (fleetSearchEl) {
    fleetSearchEl.value = '';
    fleetSearchEl.setAttribute('readonly', 'readonly');
    const unlockFleetSearch = () => {
      fleetSearchUserInteracted = true;
      fleetSearchEl.removeAttribute('readonly');
    };
    fleetSearchEl.addEventListener('pointerdown', unlockFleetSearch);
    fleetSearchEl.addEventListener('keydown', unlockFleetSearch);
    fleetSearchEl.addEventListener('input', (e) => {
      // Block Chrome/Edge Password Manager from auto-filling saved account username (e.g. "kiempd") on page load
      if (!fleetSearchUserInteracted) {
        e.target.value = '';
        activeFleetSearchQuery = '';
        renderDeviceGrid(currentDeviceList);
        return;
      }
      activeFleetSearchQuery = e.target.value.trim();
      renderDeviceGrid(currentDeviceList);
    });
    // Multi-pass sweep to clear late browser autofill injections at 100ms, 350ms, and 900ms
    [100, 350, 900].forEach((delayMs) => {
      setTimeout(() => {
        if (fleetSearchEl && !fleetSearchUserInteracted && fleetSearchEl.value) {
          fleetSearchEl.value = '';
          activeFleetSearchQuery = '';
          renderDeviceGrid(currentDeviceList);
        }
      }, delayMs);
    });
  }

  const getDeviceMetaModal = () => document.getElementById('modalDeviceMeta');
  const metaGroupCombobox = document.getElementById('metaGroupCombobox');
  const inpMetaGroupName = document.getElementById('inpMetaGroupName');
  const btnToggleMetaGroupDropdown = document.getElementById('btnToggleMetaGroupDropdown');
  const metaGroupDropdown = document.getElementById('metaGroupDropdown');

  function getPresetGroupItems() {
    const base = [
      { value: 'Default', label: t('dashboard.group_default') !== 'dashboard.group_default' ? t('dashboard.group_default') : 'Mặc định' },
      { value: 'Favorites', label: t('dashboard.group_fav') !== 'dashboard.group_fav' ? t('dashboard.group_fav') : 'Yêu thích' },
      { value: 'Work', label: t('dashboard.group_work') !== 'dashboard.group_work' ? t('dashboard.group_work') : 'Văn phòng' },
      { value: 'Servers', label: t('dashboard.group_servers') !== 'dashboard.group_servers' ? t('dashboard.group_servers') : 'Máy chủ (Server)' },
      { value: 'Personal', label: t('dashboard.group_personal') !== 'dashboard.group_personal' ? t('dashboard.group_personal') : 'Cá nhân' }
    ];
    const seen = new Set(base.map(i => i.value.toLowerCase()));
    seen.add('mặc định');
    if (Array.isArray(currentDeviceList)) {
      currentDeviceList.forEach(d => {
        const g = String(d?.group_name || '').trim();
        if (g && !seen.has(g.toLowerCase())) {
          seen.add(g.toLowerCase());
          base.push({ value: g, label: g });
        }
      });
    }
    return base;
  }

  function formatGroupDisplayValue(rawVal) {
    const clean = String(rawVal || 'Default').trim() || 'Default';
    const items = getPresetGroupItems();
    const hit = items.find(i => i.value.toLowerCase() === clean.toLowerCase() || i.label.toLowerCase() === clean.toLowerCase());
    return hit ? hit.value : clean;
  }

  function closeMetaGroupDropdown() {
    metaGroupDropdown?.classList.add('hidden');
    metaGroupCombobox?.classList.remove('open');
  }

  function renderMetaGroupDropdown(filterText = '') {
    if (!metaGroupDropdown) return;
    const items = getPresetGroupItems();
    const curRaw = String(inpMetaGroupName?.value || '').trim();
    const q = String(filterText || '').trim().toLowerCase();
    const filtered = q
      ? items.filter(i => i.value.toLowerCase().includes(q) || i.label.toLowerCase().includes(q))
      : items;

    let html = filtered.map(item => {
      const isAct = curRaw.toLowerCase() === item.value.toLowerCase() || curRaw.toLowerCase() === item.label.toLowerCase();
      const subHtml = item.label.toLowerCase() !== item.value.toLowerCase()
        ? `<span class="meta-group-option-sub mono-font">${escapeHtml(item.value)}</span>`
        : '';
      return `<button type="button" class="meta-group-option ${isAct ? 'active' : ''}" data-group-val="${escapeHtml(item.value)}" role="option" aria-selected="${isAct ? 'true' : 'false'}">
        <span>${escapeHtml(item.label)}</span>
        ${subHtml}
      </button>`;
    }).join('');

    if (q && !items.some(i => i.value.toLowerCase() === q || i.label.toLowerCase() === q)) {
      html += `<button type="button" class="meta-group-option" data-group-val="${escapeHtml(curRaw)}" role="option">
        <span>+ ${escapeHtml(curRaw)}</span>
        <span class="meta-group-option-sub mono-font">NEW</span>
      </button>`;
    }

    metaGroupDropdown.innerHTML = html;
    metaGroupDropdown.classList.remove('hidden');
    metaGroupCombobox?.classList.add('open');
  }

  inpMetaGroupName?.addEventListener('focus', () => {
    // Always show full group list on focus (unlike native datalist which hides all options when pre-filled!)
    renderMetaGroupDropdown('');
  });

  inpMetaGroupName?.addEventListener('click', (e) => {
    e.stopPropagation();
    renderMetaGroupDropdown('');
  });

  inpMetaGroupName?.addEventListener('input', () => {
    renderMetaGroupDropdown(inpMetaGroupName.value);
  });

  inpMetaGroupName?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeMetaGroupDropdown();
    }
  });

  btnToggleMetaGroupDropdown?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (metaGroupDropdown && !metaGroupDropdown.classList.contains('hidden')) {
      closeMetaGroupDropdown();
    } else {
      inpMetaGroupName?.focus();
      renderMetaGroupDropdown('');
    }
  });

  metaGroupDropdown?.addEventListener('mousedown', (e) => {
    const opt = e.target.closest('.meta-group-option');
    if (!opt) return;
    e.preventDefault();
    e.stopPropagation();
    const val = opt.getAttribute('data-group-val') || 'Default';
    if (inpMetaGroupName) {
      inpMetaGroupName.value = val;
    }
    closeMetaGroupDropdown();
  });

  document.addEventListener('click', (e) => {
    if (metaGroupCombobox && !metaGroupCombobox.contains(e.target)) {
      closeMetaGroupDropdown();
    }
  });

  document.addEventListener('click', (e) => {
    const metaBtn = e.target.closest('.btn-edit-device-meta');
    if (!metaBtn) return;
    e.stopPropagation();
    e.preventDefault();
    const room = metaBtn.dataset.room || '';
    const modal = getDeviceMetaModal();
    if (!modal) return;
    document.getElementById('inpMetaRoomId').value = room;
    document.getElementById('deviceMetaSubtitle').textContent = `${metaBtn.dataset.name || room} // ${room}`;
    document.getElementById('inpMetaGroupName').value = formatGroupDisplayValue(metaBtn.dataset.group || 'Default');
    document.getElementById('inpMetaTags').value = metaBtn.dataset.tags || '';
    document.getElementById('inpMetaNotes').value = metaBtn.dataset.notes || '';
    closeMetaGroupDropdown();
    modal.classList.remove('hidden');
  });

  document.getElementById('btnCancelDeviceMeta')?.addEventListener('click', () => {
    closeMetaGroupDropdown();
    getDeviceMetaModal()?.classList.add('hidden');
  });

  getDeviceMetaModal()?.addEventListener('click', (e) => {
    if (e.target === getDeviceMetaModal()) {
      closeMetaGroupDropdown();
      getDeviceMetaModal()?.classList.add('hidden');
    }
  });

  document.getElementById('btnSaveDeviceMeta')?.addEventListener('click', async () => {
    const roomId = document.getElementById('inpMetaRoomId')?.value;
    const groupName = formatGroupDisplayValue(document.getElementById('inpMetaGroupName')?.value.trim() || 'Default');
    const tags = document.getElementById('inpMetaTags')?.value.trim() || '';
    const notes = document.getElementById('inpMetaNotes')?.value.trim() || '';
    if (!roomId) return;
    try {
      const res = await apiFetch('/api/devices/meta', 'POST', { roomId, groupName, tags, notes });
      if (res && res.success) {
        closeMetaGroupDropdown();
        getDeviceMetaModal()?.classList.add('hidden');
        showToast(t('toast.save_meta_success'), 'success');
        loadDeviceFleet(true);
      }
    } catch (err) {
      showToast(err.message || t('toast.save_meta_failed'), 'error');
    }
  });

  document.getElementById('btnOpenWolModal')?.addEventListener('click', async () => {
    const mac = await showPromptModal({
      title: 'Wake-on-LAN (Magic Packet)',
      message: t('wol.prompt_msg'),
      defaultValue: '00:11:22:33:44:55',
      placeholder: 'AA:BB:CC:DD:EE:FF',
      confirmText: t('wol.prompt_btn'),
      cancelText: t('dialog.btn_cancel') || 'Hủy'
    });
    if (mac && mac.trim()) {
      if (isConnected && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'wake_on_lan_request', mac: mac.trim(), mac_address: mac.trim() }));
        recordClientAudit('WAKE_ON_LAN', { mac: mac.trim() });
      } else {
        showToast(t('toast.wol_offline_error') || 'Cần kết nối tới máy trạm trong mạng LAN để gửi Wake-on-LAN.', 'warning');
      }
    }
  });

  // --- FILE EXPLORER NEW FILE & DEEP SEARCH (Requirement 12) ---
  document.getElementById('btnExpNewFile')?.addEventListener('click', async () => {
    if (!isConnected || !ws) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    const fileName = await showPromptModal({
      title: t('files.btn_new_file_title') || 'Tạo tệp mới',
      message: t('files.new_file_msg'),
      defaultValue: 'new_file.txt',
      confirmText: t('files.new_file_btn'),
      cancelText: t('dialog.btn_cancel') || 'Hủy'
    });
    if (fileName && fileName.trim()) {
      ws.send(JSON.stringify({
        type: 'file_create_request',
        parent_dir: remoteCurrentPath || 'desktop',
        name: fileName.trim(),
        content: ''
      }));
    }
  });

  document.getElementById('btnExpDeepSearch')?.addEventListener('click', async () => {
    if (!isConnected || !ws) {
      showToast(t('toast.not_connected'), 'info');
      return;
    }
    const query = await showPromptModal({
      title: t('files.btn_deep_search_title') || 'Tìm kiếm tệp đệ quy',
      message: t('files.deep_search_msg'),
      defaultValue: explorerSearchInput?.value || '',
      confirmText: t('files.deep_search_btn'),
      cancelText: t('dialog.btn_cancel') || 'Hủy'
    });
    if (query && query.trim()) {
      ws.send(JSON.stringify({
        type: 'file_search_request',
        path: remoteCurrentPath || 'desktop',
        root_dir: remoteCurrentPath || 'desktop',
        query: query.trim()
      }));
    }
  });

  // --- TERMINAL QUICK COMMAND CHIPS & LOG EXPORT (Requirement 12) ---
  document.querySelectorAll('#terminalQuickBar .term-quick-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const cmd = chip.dataset.termCmd;
      if (!cmd) return;
      if (!isConnected || !ws) {
        showToast(t('toast.connect_before_terminal'), 'info');
        return;
      }
      terminalOutput.textContent += `${currentTerminalPrompt}${cmd}\n`;
      terminalScreen.scrollTop = terminalScreen.scrollHeight;
      lastDispatchedTerminalCmd = cmd.trim();
      ws.send(JSON.stringify({ type: 'terminal_input', command: cmd + '\n' }));
    });
  });

  document.getElementById('btnExportTerminalLog')?.addEventListener('click', () => {
    const content = terminalOutput?.textContent || '';
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    downloadBlob(blob, `meikova-terminal-${currentRoom || 'session'}-${Date.now()}.txt`);
    showToast(t('toast.export_terminal_success'), 'success');
  });

  // --- TASK MANAGER PROCESS SORTING (Requirement 12) ---
  let currentProcessSort = 'ram';
  document.querySelectorAll('.proc-sort-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.proc-sort-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentProcessSort = btn.dataset.procSort || 'ram';
      if (currentProcessList && currentProcessList.length > 0) {
        currentProcessList.sort((a, b) => {
          if (currentProcessSort === 'name') return String(a.name || '').localeCompare(String(b.name || ''));
          if (currentProcessSort === 'pid') return (a.pid || 0) - (b.pid || 0);
          return (b.memory_mb || 0) - (a.memory_mb || 0);
        });
        renderProcessTable();
      }
    });
  });

  initTunnelController();
  // Start app
  initApp();

  // --- MULTI-SESSION TABS & POPOUT ENGINE (Vấn đề 3) ---
  let isSessionTabsBarOpen = false;

  function updateRemoteSessionTabs() {
    const bar = document.getElementById('remoteSessionTabsBar');
    const list = document.getElementById('remoteSessionTabsList');
    if (!bar || !list) return;

    if (currentView !== 'remote' || !currentRoom || !isSessionTabsBarOpen) {
      bar.classList.add('hidden');
      return;
    }

    bar.classList.remove('hidden');

    const devices = (currentDeviceList && currentDeviceList.length > 0) ? currentDeviceList : [];
    let devItems = [...devices];
    const exists = devItems.some(d => d.room_id === currentRoom);
    if (!exists) {
      devItems.unshift({
        room_id: currentRoom,
        device_name: currentRoom,
        is_online: 1,
        pin: currentPin || ''
      });
    }

    list.innerHTML = devItems.map(d => {
      const isActive = d.room_id === currentRoom;
      const isOnline = d.is_online === 1;
      return `
        <div class="session-tab-pill ${isActive ? 'active' : ''}" data-room="${escapeHtml(d.room_id)}" data-pin="${escapeHtml(d.pin || '')}">
          <span class="session-tab-dot ${isOnline ? 'online' : 'offline'}"></span>
          <span class="session-tab-name mono-font">${escapeHtml(d.device_name || d.room_id)}</span>
          <button type="button" class="session-tab-popout" title="Mở trong tab mới / cửa sổ riêng" data-room="${escapeHtml(d.room_id)}" data-pin="${escapeHtml(d.pin || '')}">
            <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
          </button>
        </div>
      `;
    }).join('');

    list.querySelectorAll('.session-tab-pill').forEach(pill => {
      pill.addEventListener('click', (e) => {
        if (e.target.closest('.session-tab-popout')) return;
        const room = pill.dataset.room;
        const pin = pill.dataset.pin || '';
        if (room && room !== currentRoom) {
          startRemoteSession(defaultWsUrl, room, pin);
        }
      });
    });

    list.querySelectorAll('.session-tab-popout').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const room = btn.dataset.room;
        const pin = btn.dataset.pin || '';
        const popUrl = `/?room=${encodeURIComponent(room)}&direct=1${pin ? `#pin=${encodeURIComponent(pin)}` : ''}`;
        window.open(popUrl, '_blank', 'noopener,noreferrer');
      });
    });
  }

  // Bind Session Tab Actions & Popout Button
  document.getElementById('btnToggleSessionTabs')?.addEventListener('click', () => {
    isSessionTabsBarOpen = !isSessionTabsBarOpen;
    updateRemoteSessionTabs();
  });

  document.getElementById('btnCloseSessionTabsBar')?.addEventListener('click', () => {
    isSessionTabsBarOpen = false;
    updateRemoteSessionTabs();
  });

  document.getElementById('btnRemoteNewSessionTab')?.addEventListener('click', () => {
    quickConnectModal?.classList.remove('hidden');
    landingRoomInput?.focus();
  });

  document.getElementById('btnPopoutSession')?.addEventListener('click', () => {
    if (!currentRoom) return;
    const popUrl = `/?room=${encodeURIComponent(currentRoom)}&direct=1${currentPin ? `#pin=${encodeURIComponent(currentPin)}` : ''}`;
    window.open(popUrl, '_blank', 'noopener,noreferrer');
  });

  document.getElementById('btnQCPopout')?.addEventListener('click', () => {
    const room = qcRoomId?.value.trim();
    const pin = qcPin?.value.trim() || '';
    if (!room) {
      showToast(t('toast.enter_room_id'), 'warning');
      return;
    }
    quickConnectModal.classList.add('hidden');
    const popUrl = `/?room=${encodeURIComponent(room)}&direct=1${pin ? `#pin=${encodeURIComponent(pin)}` : ''}`;
    window.open(popUrl, '_blank', 'noopener,noreferrer');
  });

  window.addEventListener('hashchange', () => {
    const route = getRouteStateFromUrl();
    if (route.room && route.room !== currentRoom) {
      currentRoom = route.room;
      currentPin = route.pin || sessionStorage.getItem('meikova_relay_pin_' + route.room) || '';
      switchView('remote', false);
      startRemoteSession(defaultWsUrl, route.room, currentPin);
    }
  });

})();


// --- Desktop Frameless Custom Titlebar & Shell Isolation (Law 5) ---
function initDesktopTitlebar() {
  const isDesktopEnv = () => {
    try {
      return (
        typeof window.pywebview !== 'undefined' ||
        window.isDesktopShell === true
      );
    } catch (_) {
      return false;
    }
  };

  const setupTitlebar = () => {
    if (!isDesktopEnv()) return false;
    document.body.classList.add('is-desktop-shell');
    const titlebar = document.getElementById('desktop-titlebar');
    if (titlebar) {
      titlebar.style.display = 'flex';
    }

    const btnMin = document.getElementById('dt-btn-min');
    const btnMax = document.getElementById('dt-btn-max');
    const btnClose = document.getElementById('dt-btn-close');

    if (btnMin) {
      btnMin.onclick = (e) => {
        e.stopPropagation();
        if (window.pywebview && window.pywebview.api) {
          if (typeof window.pywebview.api.minimize_window === 'function') {
            window.pywebview.api.minimize_window();
          } else if (typeof window.pywebview.api.minimize === 'function') {
            window.pywebview.api.minimize();
          }
        }
      };
    }

    if (btnMax) {
      btnMax.onclick = async (e) => {
        e.stopPropagation();
        try {
          if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.toggle_maximize === 'function') {
            const isMax = await window.pywebview.api.toggle_maximize();
            updateMaxIcon(isMax);
          }
        } catch (_) {}
      };
    }

    if (btnClose) {
      btnClose.onclick = (e) => {
        e.stopPropagation();
        if (window.pywebview && window.pywebview.api) {
          if (typeof window.pywebview.api.close_window === 'function') {
            window.pywebview.api.close_window();
          } else if (typeof window.pywebview.api.minimize_to_tray === 'function') {
            window.pywebview.api.minimize_to_tray();
          }
        }
      };
    }

    if (titlebar) {
      titlebar.ondblclick = (e) => {
        if (e.target.closest('.desktop-titlebar__controls')) return;
        btnMax && btnMax.click();
      };
      titlebar.onmousedown = (e) => {
        if (e.target.closest('.desktop-titlebar__controls')) return;
        if (window.pywebview && window.pywebview.api) {
          if (typeof window.pywebview.api.start_drag === 'function') {
            window.pywebview.api.start_drag();
          } else if (typeof window.pywebview.api.drag_window === 'function') {
            window.pywebview.api.drag_window();
          }
        }
      };
    }
    return true;
  };

  function updateMaxIcon(isMax) {
    const icon = document.getElementById('dt-max-icon');
    if (!icon) return;
    if (isMax) {
      icon.innerHTML = '<path d="M3 1.5h6v6H3z M1.5 3.5h1.5v5.5h5.5v1.5H1.5z" fill="none" stroke="currentColor" stroke-width="1.1"/>';
    } else {
      icon.innerHTML = '<rect x="1.5" y="1.5" width="8" height="8" rx="0.8"/>';
    }
  }

  if (!setupTitlebar()) {
    window.addEventListener('pywebviewready', setupTitlebar);
    setTimeout(setupTitlebar, 300);
    setTimeout(setupTitlebar, 1000);
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDesktopTitlebar);
  } else {
    initDesktopTitlebar();
  }
}

  // --- SUB-LISTS & SEARCH FOR SHORTCUTS MENU ---
  const inpSearchShortcuts = document.getElementById('inpSearchShortcuts');
  const shortcutsItems = document.querySelectorAll('#shortcutsMenuList .quality-menu-item');
  const shortcutsSections = document.querySelectorAll('#shortcutsMenuList [data-shortcut-section]');

  function filterShortcutsMenu() {
    const q = (inpSearchShortcuts?.value || '').toLowerCase().trim();
    let visibleCount = 0;
    const visibleSections = new Set();

    shortcutsItems.forEach(item => {
      const itemGroup = item.getAttribute('data-shortcut-item-group');
      const text = item.textContent.toLowerCase();
      const combo = (item.getAttribute('data-system-combo') || '').toLowerCase();
      const matchesQuery = !q || text.includes(q) || combo.includes(q);

      item.classList.toggle('hidden', !matchesQuery);
      if (matchesQuery) {
        visibleCount++;
        if (itemGroup) visibleSections.add(itemGroup);
      }
    });

    shortcutsSections.forEach(sec => {
      const secGroup = sec.getAttribute('data-shortcut-section');
      sec.classList.toggle('hidden', !visibleSections.has(secGroup) && !!q);
    });

    let emptyNotice = document.getElementById('shortcutsEmptyNotice');
    if (visibleCount === 0) {
      if (!emptyNotice) {
        emptyNotice = document.createElement('div');
        emptyNotice.id = 'shortcutsEmptyNotice';
        emptyNotice.className = 'menu-empty-notice mono-font';
        emptyNotice.textContent = t('deck.no_shortcuts_found') || 'Không tìm thấy phím tắt phù hợp';
        document.getElementById('shortcutsMenuList')?.appendChild(emptyNotice);
      }
      emptyNotice.classList.remove('hidden');
    } else {
      emptyNotice?.classList.add('hidden');
    }
  }

  inpSearchShortcuts?.addEventListener('input', filterShortcutsMenu);
  inpSearchShortcuts?.addEventListener('click', (e) => e.stopPropagation());
  inpSearchShortcuts?.addEventListener('keydown', (e) => e.stopPropagation());

  // --- SUB-LISTS & SEARCH FOR MORE TOOLS MENU ---
  const inpSearchTools = document.getElementById('inpSearchTools');
  const toolsItems = document.querySelectorAll('#toolsMenuList .quality-menu-item');
  const toolsSections = document.querySelectorAll('#toolsMenuList [data-tools-section]');

  function filterToolsMenu() {
    const q = (inpSearchTools?.value || '').toLowerCase().trim();
    let visibleCount = 0;
    const visibleSections = new Set();

    toolsItems.forEach(item => {
      const itemGroup = item.getAttribute('data-tools-item-group');
      const text = item.textContent.toLowerCase();
      const matchesQuery = !q || text.includes(q);

      item.classList.toggle('hidden', !matchesQuery);
      if (matchesQuery) {
        visibleCount++;
        if (itemGroup) visibleSections.add(itemGroup);
      }
    });

    toolsSections.forEach(sec => {
      const secGroup = sec.getAttribute('data-tools-section');
      sec.classList.toggle('hidden', !visibleSections.has(secGroup) && !!q);
    });

    let emptyNotice = document.getElementById('toolsEmptyNotice');
    if (visibleCount === 0) {
      if (!emptyNotice) {
        emptyNotice = document.createElement('div');
        emptyNotice.id = 'toolsEmptyNotice';
        emptyNotice.className = 'menu-empty-notice mono-font';
        emptyNotice.textContent = t('deck.no_tools_found') || 'Không tìm thấy tiện ích phù hợp';
        document.getElementById('toolsMenuList')?.appendChild(emptyNotice);
      }
      emptyNotice.classList.remove('hidden');
    } else {
      emptyNotice?.classList.add('hidden');
    }
  }

  inpSearchTools?.addEventListener('input', filterToolsMenu);
  inpSearchTools?.addEventListener('click', (e) => e.stopPropagation());
  inpSearchTools?.addEventListener('keydown', (e) => e.stopPropagation());
