import type { DataSaverMode } from "../media";
import type { LinkQuality } from "../media/link-quality";

/** One person's Data Saver choice in a call, and whether to offer it when their link turns weak. */
export class DataSaverChoice {
  #mode: DataSaverMode = "off";
  /** They turned Data Saver on or dismissed the offer in this call, so it is not offered again. */
  #answered = false;

  get mode(): DataSaverMode {
    return this.#mode;
  }

  /** Each join is a new call: a person who joined with it on has answered; anyone else may be offered it once. */
  join(mode: DataSaverMode = this.#mode): void {
    this.#mode = mode;
    this.#answered = mode !== "off";
  }

  /** Returns whether this turned Data Saver on from off. */
  choose(mode: DataSaverMode): boolean {
    const turnedOn = this.#mode === "off" && mode !== "off";
    if (mode !== "off") this.#answered = true;
    this.#mode = mode;
    return turnedOn;
  }

  dismiss(): void {
    this.#answered = true;
  }

  /**
   * Whether to offer Data Saver now. Data Saver cuts media, so a link that is only slow for Sync gains nothing from it.
   * Never false, so a cleared offer does not survive the spread of the previous media slice.
   */
  suggested(link: LinkQuality, syncLive: boolean): true | undefined {
    return this.#mode === "off" && !this.#answered && syncLive && link.tier !== "good" && link.reason !== "sync" ? true : undefined;
  }
}
