/** jsdom ships no types. This is the part the site's build uses. */
declare module "jsdom" {
  export const JSDOM: new (html: string, options?: { readonly url?: string; readonly runScripts?: "outside-only" }) => { readonly window: Window & typeof globalThis };
}
