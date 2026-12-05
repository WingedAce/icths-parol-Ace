// Reads an Arduino sketch that IParol Synapse generated (CodeGenerator.tsx) and
// turns its show data back into timestamped pin events.
//
// Verified against the exporter and the sketch's own player:
//   - utils/sequenceExport.ts   packShow()          (how the bytes are made)
//   - components/CodeGenerator.tsx  generateSketch()  (the C++ player: playDue())
//
// The byte stream (concatenation of SHOW0[], SHOW1[], ... in order):
//   0xFD w         rowTime += w                      (2 bytes)
//   0xFE lo hi     rowTime += lo | (hi << 8)         (3 bytes, little-endian)
//   0xFC pin v     analogWrite(pin, v) at rowTime    (3 bytes)
//   b (other)      analogWrite(b >> 1, (b & 1) ? 255 : 0) at rowTime  (1 byte)
// A change plays once millis() - startTime >= rowTime, so rowTime is the
// event's timestamp in ms. Commands may straddle a table boundary, because the
// player addresses the tables as one stream (index >> TABLE_BITS, index & mask).
//
// This file only parses text. It never executes the sketch, and it has no
// imports, so it cannot touch the project, the workspace or Supabase.

export type ArduinoEvent = {
  timeMs: number;
  pin: number;
  // 0-255, exactly what the sketch passes to analogWrite().
  value: number;
  // Where the command starts in the concatenated stream (for error messages).
  byteOffset: number;
};

export type ArduinoShow = {
  // LED_PINS[] as declared, in declared order.
  pins: number[];
  tables: { name: string; bytes: number }[];
  declaredBytes: number;
  bytesPerTable: number;
  // Present only in the "play on a loop" variant of the sketch.
  loopLengthMs: number | null;
  events: ArduinoEvent[];
  // Time of the last decoded change.
  lastEventMs: number;
  // How long one play-through lasts: LOOP_LENGTH_MS for the loop variant,
  // otherwise the last change (the sketch then runs allOff() and stops).
  durationMs: number;
  // Pins that at least one event writes to, ascending.
  usedPins: number[];
  // Pins written with a value other than 0 or 255 at least once, ascending.
  dimPins: number[];
  commandCounts: {
    onOff: number;
    level: number;
    wait8: number;
    wait16: number;
  };
  warnings: string[];
};

export type ArduinoParseResult =
  | { ok: true; show: ArduinoShow }
  | { ok: false; errors: string[]; warnings: string[] };

const MEGA_MAX_PIN = 69;
const MAX_SOURCE_CHARS = 8_000_000;

// Removes // and /* */ comments but leaves string literals alone.
export function stripComments(source: string): string {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (c === '"') {
      let j = i + 1;
      while (j < n && source[j] !== '"' && source[j] !== "\n") {
        if (source[j] === "\\") j++;
        j++;
      }
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && d === "/") {
      while (i < n && source[i] !== "\n") i++;
    } else if (c === "/" && d === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      out += " ";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function parseIntList(body: string, what: string, errors: string[]): number[] {
  const tokens = body
    .split(",")
    .map((t) => t.trim())
    .filter((t, i, all) => !(t === "" && i === all.length - 1));
  const out: number[] = [];
  tokens.forEach((t, i) => {
    if (/^\d+$/.test(t)) out.push(Number(t));
    else errors.push(`${what}: entry ${i + 1} ("${t}") is not a plain number.`);
  });
  return out;
}

function parseHexBytes(body: string, name: string, errors: string[]): number[] {
  const tokens = body
    .split(",")
    .map((t) => t.trim())
    .filter((t, i, all) => !(t === "" && i === all.length - 1));
  const out: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!/^0x[0-9a-f]{1,2}$/i.test(t)) {
      errors.push(
        `${name}: entry ${i + 1} ("${t.slice(0, 20)}") is not a byte written like 0x1F.`,
      );
      if (errors.length > 20) break;
      continue;
    }
    out.push(parseInt(t, 16));
  }
  return out;
}

const squash = (s: string) => s.replace(/\s+/g, "");

export function parseArduinoExport(source: string): ArduinoParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fail = (): ArduinoParseResult => ({ ok: false, errors, warnings });

  if (typeof source !== "string" || source.trim() === "") {
    errors.push("The file is empty.");
    return fail();
  }
  if (source.length > MAX_SOURCE_CHARS) {
    errors.push("The file is far larger than any IParol Synapse export.");
    return fail();
  }

  const code = stripComments(source.replace(/^\uFEFF/, ""));

  // ---- Is this a sketch whose player we know how to read? ----
  const flat = squash(code);
  const playerMarkers = [
    "constuint8_tLED_PINS[]",
    "constuint32_tSHOW_BYTES=",
    "if(b==0xFD)",
    "if(b==0xFE)",
    "if(b==0xFC)",
    "analogWrite(b>>1,(b&1)?255:0);",
    "rowTime+=readByte(nextByte+1);",
    "rowTime+=readByte(nextByte+1)|((uint16_t)readByte(nextByte+2)<<8);",
    "analogWrite(readByte(nextByte+1),readByte(nextByte+2));",
  ];
  const missingMarkers = playerMarkers.filter((m) => !flat.includes(m));
  if (missingMarkers.length > 0) {
    errors.push(
      "This is not a sketch this importer can read: its player code does not match the one IParol Synapse generates now (it may be from an older version, or edited by hand). Nothing was decoded, because guessing the byte format could show a wrong animation.",
    );
    return fail();
  }

  // ---- Declarations ----
  const pinsMatch =
    /const\s+uint8_t\s+LED_PINS\s*\[\s*\]\s*=\s*\{([^}]*)\}\s*;/.exec(code);
  if (!pinsMatch) {
    errors.push("Could not find the LED_PINS[] list.");
    return fail();
  }
  const pins = parseIntList(pinsMatch[1], "LED_PINS", errors);
  if (errors.length > 0) return fail();
  if (new Set(pins).size !== pins.length) {
    warnings.push("LED_PINS lists the same pin more than once.");
  }
  for (const p of pins) {
    if (p > MEGA_MAX_PIN) {
      warnings.push(`LED_PINS has pin ${p}, which an Arduino Mega does not have (0-${MEGA_MAX_PIN}).`);
    }
  }

  const num = (re: RegExp) => {
    const m = re.exec(code);
    return m ? Number(m[1]) : null;
  };
  const declaredBytes = num(/const\s+uint32_t\s+SHOW_BYTES\s*=\s*(\d+)\s*;/);
  const bytesPerTable = num(/const\s+uint16_t\s+BYTES_PER_TABLE\s*=\s*(\d+)\s*;/);
  const tableBits = num(/#define\s+TABLE_BITS\s+(\d+)/);
  const loopLengthMs = num(/const\s+uint32_t\s+LOOP_LENGTH_MS\s*=\s*(\d+)\s*;/);

  if (declaredBytes === null) errors.push("Could not find SHOW_BYTES.");
  if (bytesPerTable === null) errors.push("Could not find BYTES_PER_TABLE.");
  if (tableBits === null) errors.push("Could not find TABLE_BITS.");
  if (errors.length > 0) return fail();
  if (bytesPerTable !== 2 ** (tableBits as number)) {
    errors.push(
      `BYTES_PER_TABLE (${bytesPerTable}) does not equal 2^TABLE_BITS (2^${tableBits}). The player would read the tables at the wrong places.`,
    );
    return fail();
  }
  if (declaredBytes === 0) {
    errors.push("This export contains no animation (SHOW_BYTES is 0).");
    return fail();
  }

  // ---- Data tables ----
  const tableRe =
    /const\s+uint8_t\s+SHOW(\d+)\s*\[\s*\]\s*(?:FAR_DATA\s*)?=\s*\{([^}]*)\}\s*;/g;
  const raw: { index: number; bytes: number[] }[] = [];
  for (let m = tableRe.exec(code); m; m = tableRe.exec(code)) {
    raw.push({
      index: Number(m[1]),
      bytes: parseHexBytes(m[2], `SHOW${m[1]}`, errors),
    });
  }
  if (errors.length > 0) return fail();
  if (raw.length === 0) {
    errors.push("Could not find any SHOW0[] data table.");
    return fail();
  }
  raw.forEach((t, i) => {
    if (t.index !== i) {
      errors.push(
        `Data tables must be SHOW0, SHOW1, ... in order, but table ${i + 1} is SHOW${t.index}.`,
      );
    }
  });
  if (errors.length > 0) return fail();

  // tableAddress() must send table k to SHOWk, or the player reads other data.
  const cases = [
    ...code.matchAll(
      /case\s+(\d+)\s*:\s*return\s+pgm_get_far_address\(\s*SHOW(\d+)\s*\)\s*;/g,
    ),
  ];
  if (
    cases.length !== raw.length ||
    cases.some((c, i) => Number(c[1]) !== i || Number(c[2]) !== i)
  ) {
    errors.push(
      "tableAddress() does not map table numbers to SHOW0, SHOW1, ... one-to-one, so the table boundaries cannot be trusted.",
    );
    return fail();
  }

  const bpt = bytesPerTable as number;
  const total = raw.reduce((s, t) => s + t.bytes.length, 0);
  raw.forEach((t, i) => {
    const last = i === raw.length - 1;
    if (!last && t.bytes.length !== bpt) {
      errors.push(
        `SHOW${i} has ${t.bytes.length} bytes but every table except the last must have exactly ${bpt}.`,
      );
    }
    if (last && (t.bytes.length === 0 || t.bytes.length > bpt)) {
      errors.push(`SHOW${i} has ${t.bytes.length} bytes, which is outside 1-${bpt}.`);
    }
  });
  if (total !== declaredBytes) {
    errors.push(
      `SHOW_BYTES says ${declaredBytes} but the tables hold ${total} bytes. The file may be cut off or edited.`,
    );
  }
  if (errors.length > 0) return fail();

  const stream: number[] = [];
  for (const t of raw) for (const b of t.bytes) stream.push(b);

  // ---- Decode, exactly like playDue() with unlimited time ----
  const events: ArduinoEvent[] = [];
  const counts = { onOff: 0, level: 0, wait8: 0, wait16: 0 };
  let rowTime = 0;
  let i = 0;
  while (i < stream.length) {
    const b = stream[i];
    if (b === 0xfd) {
      if (i + 1 >= stream.length) {
        errors.push(`Byte ${i}: a 0xFD wait is cut off at the end of the data.`);
        break;
      }
      rowTime += stream[i + 1];
      counts.wait8++;
      i += 2;
    } else if (b === 0xfe) {
      if (i + 2 >= stream.length) {
        errors.push(`Byte ${i}: a 0xFE wait is cut off at the end of the data.`);
        break;
      }
      rowTime += stream[i + 1] | (stream[i + 2] << 8);
      counts.wait16++;
      i += 3;
    } else if (b === 0xfc) {
      if (i + 2 >= stream.length) {
        errors.push(`Byte ${i}: a 0xFC level change is cut off at the end of the data.`);
        break;
      }
      events.push({
        timeMs: rowTime,
        pin: stream[i + 1],
        value: stream[i + 2],
        byteOffset: i,
      });
      counts.level++;
      i += 3;
    } else if (b === 0xff) {
      // The exporter never writes this (its highest pin byte is 0xFB). The
      // player would treat it as pin 127 ON, which no real board has.
      errors.push(`Byte ${i}: 0xFF is not a command IParol Synapse writes.`);
      break;
    } else {
      events.push({
        timeMs: rowTime,
        pin: b >> 1,
        value: b & 1 ? 255 : 0,
        byteOffset: i,
      });
      counts.onOff++;
      i += 1;
    }
  }
  if (errors.length > 0) return fail();

  if (events.length === 0) {
    errors.push("The data has timing bytes but no light changes.");
    return fail();
  }

  // Waits after the last change: the player consumes them and then finishes
  // without waiting, so they do not extend the show.
  if (rowTime > events[events.length - 1].timeMs) {
    warnings.push(
      "The data ends with a wait that no light change follows. The sketch ignores it, so it is not counted in the duration.",
    );
  }

  const declared = new Set(pins);
  const strays = new Set<number>();
  for (const e of events) if (!declared.has(e.pin)) strays.add(e.pin);
  if (strays.size > 0) {
    warnings.push(
      `The show writes to pin(s) ${[...strays].sort((a, b) => a - b).join(", ")} that are not in LED_PINS. The sketch never sets them as outputs.`,
    );
  }

  const lastEventMs = events[events.length - 1].timeMs;
  if (loopLengthMs !== null && loopLengthMs < lastEventMs) {
    warnings.push(
      `LOOP_LENGTH_MS (${loopLengthMs}) is shorter than the last light change (${lastEventMs} ms).`,
    );
  }

  const usedPins = [...new Set(events.map((e) => e.pin))].sort((a, b) => a - b);
  const dimPins = [
    ...new Set(
      events.filter((e) => e.value !== 0 && e.value !== 255).map((e) => e.pin),
    ),
  ].sort((a, b) => a - b);

  return {
    ok: true,
    show: {
      pins,
      tables: raw.map((t, k) => ({ name: `SHOW${k}`, bytes: t.bytes.length })),
      declaredBytes: declaredBytes as number,
      bytesPerTable: bpt,
      loopLengthMs,
      events,
      lastEventMs,
      durationMs: loopLengthMs ?? lastEventMs,
      usedPins,
      dimPins,
      commandCounts: counts,
      warnings,
    },
  };
}

// ---- Playback of the decoded events ----

export type ShowPlayer = {
  // Moves to `ms` (going backwards replays from the start) and reports whether
  // any pin changed.
  seek: (ms: number) => boolean;
  // Current value of every pin in LED_PINS (and any other pin the show wrote).
  values: () => ReadonlyMap<number, number>;
};

// Mirrors the sketch: every LED_PINS pin starts off (startShow -> allOff), a
// change applies once its time has been reached, and a non-loop sketch runs
// allOff() as soon as the last change has played.
export function createShowPlayer(show: ArduinoShow): ShowPlayer {
  const state = new Map<number, number>();
  let next = 0;
  let at = -1;
  const reset = () => {
    state.clear();
    for (const p of show.pins) state.set(p, 0);
    next = 0;
    at = -1;
  };
  reset();
  return {
    seek(ms) {
      if (ms < at) reset();
      at = ms;
      let changed = false;
      while (next < show.events.length && show.events[next].timeMs <= ms) {
        const e = show.events[next++];
        if (state.get(e.pin) !== e.value) changed = true;
        state.set(e.pin, e.value);
      }
      if (
        show.loopLengthMs === null &&
        next >= show.events.length &&
        ms >= show.lastEventMs
      ) {
        for (const [p, v] of state) {
          if (v !== 0) {
            state.set(p, 0);
            changed = true;
          }
        }
      }
      return changed;
    },
    values: () => state,
  };
}
