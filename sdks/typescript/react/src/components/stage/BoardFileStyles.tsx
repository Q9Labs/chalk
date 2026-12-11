/**
 * Rules for the file's chrome and page on the Board. They live in one injected sheet instead of utility classes, so the call route's
 * stylesheet does not carry a rule per one-off value (the page grid's width, the selected ring, the press scale).
 */
export function BoardFileStyles(): React.JSX.Element {
  return (
    <style href="chalk-board-file" precedence="default">
      {BOARD_FILE_CSS}
    </style>
  );
}

const BOARD_FILE_CSS = `
.chalk-file-btn:active{scale:.96;}
.chalk-file-btn:focus-visible{outline-color:var(--chalk-focus);}
.chalk-file-btn:disabled{opacity:.35;}
@media (hover:hover){.chalk-file-btn:hover,.chalk-file-item:hover{background-color:var(--chalk-hover);}}
@media (pointer:coarse){.chalk-file-btn{height:44px;}.chalk-file-icon{width:44px;}}
.chalk-file-count{min-width:64px;}
.chalk-file-entry:empty{display:none;}
.chalk-file-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));width:min(80vw,344px);}
.chalk-file-item[aria-current=page]{color:var(--chalk-text);}
.chalk-file-thumb{border-radius:var(--corner-sm);box-shadow:var(--elevation-hairline);}
.chalk-file-item[aria-current=page] .chalk-file-thumb{box-shadow:var(--elevation-focus-ring);}
.chalk-file-thumb img{background-color:var(--chalk-paper);}
.chalk-file-sheet{padding:0 var(--space-4) var(--space-6);}
.chalk-file-sheet[data-below]{padding-bottom:calc(var(--space-16) + var(--space-3));}
.chalk-file-sheet[data-preparing]{padding-top:var(--space-16);}
@media (min-width:640px){.chalk-file-sheet{padding-inline:var(--space-16);}}
.chalk-file-page{filter:drop-shadow(var(--chalk-shadow));}
`;
