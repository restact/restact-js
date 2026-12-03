// The version of the front-to-executor protocol, sent on every admit. The front and the executor script deploy
// separately, so a reply format change bumps it and a mismatch is refused (W5 decisions section 6). A leaf: no imports.
export const WIRE_VERSION = 1;
