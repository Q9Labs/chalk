/**
 * Records which people's tiles React rendered, through the hook React DevTools uses. React looks for the hook once, as
 * react-dom loads, so a test imports this file before react-dom.
 */
interface Fiber {
  readonly elementType: { readonly displayName?: string } | string | null;
  readonly flags: number;
  readonly memoizedProps: { readonly participant?: { readonly id: string } } | null;
  readonly child: Fiber | null;
  readonly sibling: Fiber | null;
  readonly alternate: Fiber | null;
}

/** React sets this flag on a component it called, and leaves it off one it skipped. */
const PERFORMED_WORK = 1;
let rendered: string[] = [];

function visit(first: Fiber | null): void {
  for (let fiber = first; fiber; fiber = fiber.sibling) {
    const { elementType, memoizedProps } = fiber;
    if (elementType && typeof elementType === "object" && elementType.displayName === "ParticipantTile" && fiber.flags & PERFORMED_WORK) rendered.push(memoizedProps?.participant?.id ?? "");
    // The same child as last time means React did not go below this component.
    if (fiber.child !== fiber.alternate?.child) visit(fiber.child);
  }
}

Object.assign(globalThis, {
  __REACT_DEVTOOLS_GLOBAL_HOOK__: {
    supportsFiber: true,
    inject: () => 1,
    onCommitFiberRoot: (_renderer: number, root: { readonly current: Fiber }) => visit(root.current.child),
    onCommitFiberUnmount: () => undefined,
  },
});

/** Whose tiles rendered since the last call, once per render. */
export function takeTileRenders(): readonly string[] {
  const taken = rendered;
  rendered = [];
  return taken;
}
