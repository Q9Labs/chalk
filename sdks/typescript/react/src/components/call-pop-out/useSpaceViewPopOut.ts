import type { SpaceHeaderPopOut } from "../space-header/space-header-contract";
import { getParticipantAvatarRecipe } from "../../utils/colorGenerator";
import type { SpaceViewPopOutContent } from "./SpaceViewPopOutWindow";
import { useCallPopOut } from "./useCallPopOut";

export interface SpaceViewPopOutOptions extends Omit<SpaceViewPopOutContent, "avatar"> {
  readonly generatedAvatars: boolean;
  readonly live: boolean;
  readonly colorScheme: "dark" | "light";
}

/**
 * The call view's floating window: the header control and menu switch, and the window's content. The window wires itself
 * to the call's devices and reactions when it loads, so the call's own bundle carries only what it hands over here.
 */
export function useSpaceViewPopOut({ live, colorScheme, generatedAvatars, ...content }: SpaceViewPopOutOptions): { readonly header: SpaceHeaderPopOut | undefined; readonly window: React.ReactNode } {
  const popOut = useCallPopOut({ live, colorScheme });
  return {
    header: popOut.supported && live ? { open: popOut.open, onToggle: popOut.toggle, onWarm: popOut.warm, auto: popOut.auto, onAutoChange: popOut.setAuto } : undefined,
    window: popOut.render({
      ...content,
      // The call's own avatar code, so this lazily loaded window draws the same faces without carrying a copy.
      avatar: (name) => {
        const recipe = getParticipantAvatarRecipe(name);
        return { initials: recipe.initials, facehashColors: generatedAvatars ? recipe.facehashColors : undefined };
      },
    }),
  };
}
