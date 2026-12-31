// A string from the server or from workerd, shown to an operator or a log: one "?" per character outside printable
// ASCII, then quoted and cut. A refusal text and a call's outcome both show server strings this way, so a hostile string
// can neither add a line nor carry a control character.
import { escapeAndCut } from "../stubs.ts";
import { printableAscii } from "./wire.ts";

export const shown = (text: string): string => escapeAndCut(printableAscii(text)).line;
