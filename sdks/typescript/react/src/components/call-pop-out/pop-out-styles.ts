import { DOCK_GLYPH_CSS, REACTIONS_TRAY_CSS } from "../control-bar/ShellStyles";

/** Call tokens the floating window borrows. Values are read from the live call, so dark and light follow it. */
export const POP_OUT_TOKENS = [
  "--chalk-font-family",
  "--chalk-stage",
  "--chalk-tile",
  "--chalk-raised",
  "--chalk-hover",
  "--chalk-pressed",
  "--chalk-text",
  "--chalk-muted-text",
  "--chalk-line-strong",
  "--chalk-danger",
  "--chalk-danger-hover",
  "--chalk-danger-text",
  "--chalk-focus",
  "--chalk-shadow",
  "--elevation-segment",
  "--chalk-overlay",
  "--chalk-overlay-strong",
  "--chalk-on-overlay",
  "--chalk-overlay-hairline",
  "--chalk-overlay-hover-fill",
  "--chalk-overlay-active-fill",
  "--chalk-overlay-danger",
  "--chalk-warning",
  "--chalk-overlay-warning",
  "--chalk-popover",
  "--chalk-accent-text",
  "--elevation-speaking-band",
  "--chalk-overlay-scrim-soft",
  "--chalk-motion-press",
  "--chalk-motion-enter",
  "--chalk-motion-exit",
  "--chalk-motion-move",
  "--space-0-5",
  "--space-1",
  "--space-1-5",
  "--space-2",
  "--space-2-5",
  "--space-3",
  "--type-caption",
  "--type-body",
  "--type-body-sm",
  "--type-title-sm",
  "--type-title",
  "--corner-md",
  "--corner-lg",
  "--corner-xl",
  "--corner-2xl",
  "--corner-3xl",
  "--corner-pill",
] as const;

/*
 * The window is the call, small. Seats fill it edge to edge with 4px gutters; each tile carries the call tile's face,
 * speaking ring and bottom-left name tag. The dock rises from the bottom while the pointer or keyboard is in the window,
 * lifting the bottom row's tags (short tiles hide theirs) and the self view above it. The dock's glyph motion and the
 * reactions tray come from the call's own sheet.
 */
export const POP_OUT_CSS = `
html,body{margin:0;height:100%;background:var(--chalk-stage);overflow:hidden;}
body{font-family:var(--chalk-font-family);-webkit-font-smoothing:antialiased;}
:where(.chalk-po) button{margin:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;}
.chalk-po{position:relative;width:100vw;height:100vh;overflow:hidden;background:var(--chalk-stage);color:var(--chalk-on-overlay);font-size:var(--type-body-sm);line-height:1.3;user-select:none;}
.chalk-po-tile{position:absolute;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:var(--space-3);overflow:hidden;border-radius:var(--corner-lg);background:var(--chalk-tile);container-type:size;}
.chalk-po-tile[data-fill]{inset:0;border-radius:0;}
.chalk-po-tile::after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:var(--elevation-speaking-band);opacity:0;pointer-events:none;transition:opacity var(--chalk-motion-press);}
.chalk-po-tile[data-speaking]::after{opacity:1;}
.chalk-po video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transition:opacity var(--chalk-motion-enter);}
.chalk-po video[data-playing]{opacity:1;}
.chalk-po video[data-mirrored]{transform:scaleX(-1);}
.chalk-po .chalk-po-screen{object-fit:contain;background:var(--chalk-stage);opacity:0;pointer-events:none;}
.chalk-po .chalk-po-screen[data-ready]{inset:auto;opacity:1;}
.chalk-po-face{position:relative;width:clamp(32px,40cqmin,132px);aspect-ratio:1;border-radius:50%;overflow:hidden;}
.chalk-po-face img{width:100%;height:100%;object-fit:cover;}
.chalk-po-face-initials{display:grid;place-items:center;width:100%;height:100%;background:var(--chalk-raised);color:var(--chalk-text);font-size:var(--type-title);font-weight:600;}
.chalk-po-waiting{margin:0;color:var(--chalk-muted-text);font-size:var(--type-caption);font-weight:500;text-align:center;}
.chalk-po-tile[data-playing] .chalk-po-waiting{position:absolute;z-index:1;inset-block-start:var(--space-3);inset-inline:0;color:var(--chalk-on-overlay);text-shadow:var(--elevation-segment);}
.chalk-po-tag{position:absolute;z-index:1;inset-inline-start:var(--space-2);inset-block-end:var(--space-2);display:flex;align-items:center;gap:var(--space-1-5);height:24px;max-width:calc(100% - 16px);box-sizing:border-box;padding:0 var(--space-2);border-radius:var(--corner-md);background:var(--chalk-overlay);color:var(--chalk-on-overlay);font-size:var(--type-caption);line-height:1.4;font-weight:500;white-space:nowrap;pointer-events:none;transition:transform var(--chalk-motion-move),opacity var(--chalk-motion-exit);}
.chalk-po-tag span{min-width:0;overflow:hidden;text-overflow:ellipsis;unicode-bidi:plaintext;}
.chalk-po-tag > svg{flex:none;color:var(--chalk-overlay-danger);}
.chalk-po-hand{display:flex;flex:none;align-items:center;gap:1px;color:var(--chalk-overlay-warning);font-size:var(--type-caption);font-weight:700;}
.chalk-po-reaction{position:absolute;z-index:1;inset-block-start:var(--space-2);inset-inline-start:var(--space-2);display:flex;align-items:center;gap:var(--space-0-5);padding:var(--space-0-5) var(--space-1-5);border-radius:var(--corner-pill);background:var(--chalk-overlay);font-size:var(--type-title-sm);line-height:1;animation:chalk-po-pop var(--chalk-motion-enter) both;}
.chalk-po-reaction b{font-size:var(--type-caption);color:var(--chalk-on-overlay);}
@keyframes chalk-po-pop{from{opacity:0;transform:scale(.6);}}
.chalk-po-more{position:absolute;z-index:2;inset-block-start:var(--space-2);inset-inline-end:var(--space-2);display:flex;align-items:center;gap:var(--space-1-5);height:24px;padding:0 var(--space-2);border-radius:var(--corner-md);background:var(--chalk-overlay);color:var(--chalk-on-overlay);font-size:var(--type-caption);font-weight:600;pointer-events:none;}
.chalk-po-strip{position:absolute;display:flex;align-items:center;gap:var(--space-2);box-sizing:border-box;padding:var(--space-1) var(--space-2);color:var(--chalk-text);font-size:var(--type-caption);font-weight:500;white-space:nowrap;}
.chalk-po-strip .chalk-po-face{width:24px;flex:none;}
.chalk-po-strip[data-speaking] .chalk-po-face,.chalk-po-strip[data-speaking] .chalk-po-thumb{box-shadow:var(--elevation-speaking-band);}
.chalk-po-strip > svg{flex:none;color:var(--chalk-danger-text);}
.chalk-po-strip .chalk-po-hand{color:var(--chalk-warning);}
.chalk-po-strip-name{min-width:0;overflow:hidden;text-overflow:ellipsis;unicode-bidi:plaintext;}
.chalk-po-thumb{position:relative;display:grid;place-items:center;flex:none;height:100%;aspect-ratio:16/9;border-radius:var(--corner-md);overflow:hidden;background:var(--chalk-tile);container-type:size;}
.chalk-po-strip[data-kind=none]{inset-block-start:var(--space-2);inset-inline-start:var(--space-2);height:24px;max-width:calc(100% - 16px);border-radius:var(--corner-md);background:var(--chalk-overlay);color:var(--chalk-on-overlay);opacity:0;transition:opacity var(--chalk-motion-exit);}
.chalk-po[data-controls] .chalk-po-strip[data-kind=none]{opacity:1;transition:opacity var(--chalk-motion-enter);}
.chalk-po-self ~ .chalk-po-tag,.chalk-po-tile[data-fill]:has(~ .chalk-po-self) .chalk-po-tag{max-width:calc(100% - 24px - clamp(64px,24vw,112px));}
.chalk-po-self{position:absolute;inset-inline-end:var(--space-2);inset-block-end:var(--space-2);width:clamp(64px,24vw,112px);aspect-ratio:16/9;border-radius:var(--corner-lg);overflow:hidden;background:var(--chalk-tile);outline:1px solid var(--chalk-overlay-hairline);box-shadow:var(--chalk-shadow);transition:transform var(--chalk-motion-move);}
.chalk-po-limit{position:absolute;z-index:3;inset-block-start:var(--space-2);left:50%;translate:-50% 0;display:flex;align-items:center;gap:var(--space-1-5);height:28px;box-sizing:border-box;padding:0 var(--space-1) 0 var(--space-2);border-radius:var(--corner-pill);background:var(--chalk-overlay-strong);outline:1px solid var(--chalk-overlay-hairline);color:var(--chalk-on-overlay);font-size:var(--type-caption);font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums;}
.chalk-po-limit:not(:has(button)){padding-inline-end:var(--space-2);}
.chalk-po-limit > svg{flex:none;color:var(--chalk-overlay-warning);}
.chalk-po-limit[data-urgent] > svg,.chalk-po-limit[data-urgent] time{color:var(--chalk-overlay-danger);}
.chalk-po .chalk-po-limit-action{height:22px;padding:0 var(--space-2);border-radius:var(--corner-pill);background:var(--chalk-on-overlay);color:var(--chalk-overlay-strong);font-weight:600;}
.chalk-po .chalk-po-limit-action:focus-visible{outline:2px solid var(--chalk-focus);outline-offset:2px;}
.chalk-po-scrim{position:absolute;inset-inline:0;inset-block-end:0;height:96px;background:linear-gradient(to top,var(--chalk-overlay-scrim-soft),transparent);opacity:0;pointer-events:none;transition:opacity var(--chalk-motion-exit);}
.chalk-po-controls{position:absolute;z-index:3;inset-inline:0;inset-block-end:var(--space-3);display:flex;justify-content:center;gap:var(--space-2);opacity:0;transform:translateY(6px);transition:opacity var(--chalk-motion-exit),transform var(--chalk-motion-exit);}
.chalk-po[data-controls] .chalk-po-controls{opacity:1;transform:none;transition:opacity var(--chalk-motion-enter),transform var(--chalk-motion-enter);}
.chalk-po[data-controls] .chalk-po-limit{position:absolute;z-index:3;inset-block-start:var(--space-2);left:50%;translate:-50% 0;display:flex;align-items:center;gap:var(--space-1-5);height:28px;box-sizing:border-box;padding:0 var(--space-1) 0 var(--space-2);border-radius:var(--corner-pill);background:var(--chalk-overlay-strong);outline:1px solid var(--chalk-overlay-hairline);color:var(--chalk-on-overlay);font-size:var(--type-caption);font-weight:600;white-space:nowrap;font-variant-numeric:tabular-nums;}
.chalk-po-limit:not(:has(button)){padding-inline-end:var(--space-2);}
.chalk-po-limit > svg{flex:none;color:var(--chalk-overlay-warning);}
.chalk-po-limit[data-urgent] > svg,.chalk-po-limit[data-urgent] time{color:var(--chalk-overlay-danger);}
.chalk-po .chalk-po-limit-action{height:22px;padding:0 var(--space-2);border-radius:var(--corner-pill);background:var(--chalk-on-overlay);color:var(--chalk-overlay-strong);font-weight:600;}
.chalk-po .chalk-po-limit-action:focus-visible{outline:2px solid var(--chalk-focus);outline-offset:2px;}
.chalk-po-scrim{opacity:1;transition:opacity var(--chalk-motion-enter);}
.chalk-po[data-controls] .chalk-po-self,.chalk-po[data-controls] [data-bottom] .chalk-po-tag{transform:translateY(-52px);}
.chalk-po[data-controls] [data-bottom][data-short] .chalk-po-tag,.chalk-po[data-tray] .chalk-po-tag,.chalk-po[data-tray] .chalk-po-strip{opacity:0;}
.chalk-po-button{display:grid;place-items:center;width:40px;height:40px;border-radius:var(--corner-pill);background:var(--chalk-raised);color:var(--chalk-text);outline:1px solid var(--chalk-line-strong);transition:transform var(--chalk-motion-press),background-color var(--chalk-motion-press);}
.chalk-po-button[data-off]{color:var(--chalk-danger-text);}
.chalk-po-button[data-leave]{width:52px;background:var(--chalk-danger);color:var(--chalk-on-overlay);outline:0;margin-inline-start:var(--space-2);}
.chalk-po-button[aria-expanded=true]{background:var(--chalk-pressed);}
.chalk-po-button:disabled{opacity:.5;cursor:default;}
.chalk-po-button:active:not(:disabled){transform:scale(.96);}
.chalk-po-button:focus-visible,.chalk-po .chalk-shell-reactions button:focus-visible{outline:2px solid var(--chalk-focus);outline-offset:2px;}
.chalk-po-tray{position:absolute;inset-inline:0;inset-block-end:calc(100% + var(--space-2));display:flex;justify-content:center;pointer-events:none;}
.chalk-po .chalk-shell-reactions{max-width:calc(100vw - 16px);box-sizing:border-box;color:var(--chalk-text);pointer-events:auto;}
@media (hover:hover){
  .chalk-po-button:hover:not(:disabled){background:var(--chalk-hover);}
  .chalk-po-button[data-leave]:hover{background:var(--chalk-danger-hover);}
}
@media (max-width:340px),(max-height:200px){
  .chalk-po-self{display:none;}
  .chalk-po-controls{gap:var(--space-1-5);}
  .chalk-po-button[data-leave]{width:44px;margin-inline-start:var(--space-1);}
}
@media (max-width:280px){
  .chalk-po-controls{gap:var(--space-1);}
  .chalk-po-button{width:32px;height:32px;}
  .chalk-po-button[data-leave]{width:40px;}
  .chalk-po .chalk-shell-emoji{width:32px;height:32px;}
}
${DOCK_GLYPH_CSS}
${REACTIONS_TRAY_CSS}
@media (prefers-reduced-motion:reduce){
  .chalk-po *,.chalk-po{transition-duration:0ms !important;}
  .chalk-po-reaction,.chalk-shell-reactions-enter,.chalk-shell-reactions-button svg,.chalk-shell-emoji:hover > span,.chalk-shell-media[data-busy="true"] .chalk-shell-media-trace{animation:none !important;}
}
`;
