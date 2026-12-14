import { mountCallStates } from "./mount";
import { CALL_STATES } from "./states";
import { POP_OUT_STATES } from "./pop-out";

mountCallStates([...POP_OUT_STATES, ...CALL_STATES]);
