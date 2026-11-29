"""Writes a draft score as MusicXML 4.0: one part, two staves, and printed accidentals."""

import io
import math
import xml.etree.ElementTree as ET

from .notation import DraftScore, Symbol, SymbolPitch, VoiceLine, spell_pitch
from .types import TICKS

# MusicXML voice numbers: right hand 1 and 2, left hand 5 and 6.
XML_VOICE = {("right", 1): 1, ("right", 2): 2, ("left", 1): 5, ("left", 2): 6}
STAFF = {"right": 1, "left": 2}
ACCIDENTAL_NAMES = {-2: "flat-flat", -1: "flat", 0: "natural", 1: "sharp", 2: "double-sharp"}
SHARPS_IN_ORDER = "FCGDAEB"
FLATS_IN_ORDER = "BEADGCF"


def write_musicxml(score: DraftScore) -> bytes:
    root = ET.Element("score-partwise", version="4.0")
    part_list = ET.SubElement(root, "part-list")
    score_part = ET.SubElement(part_list, "score-part", id="P1")
    ET.SubElement(score_part, "part-name").text = "Piano"
    part = ET.SubElement(root, "part", id="P1")

    printed = _printed_accidentals(score)
    timeline = score.timeline
    for bar in range(score.bars):
        number = str(bar) if timeline.pickup else str(bar + 1)
        measure = ET.SubElement(part, "measure", number=number)
        if timeline.pickup and bar == 0:
            measure.set("implicit", "yes")
        if bar == 0:
            _header(measure, score)
        bar_start = timeline.bar_start(bar)
        length = timeline.bar_length(bar)
        lines = [
            line
            for line in sorted(score.voices, key=lambda v: XML_VOICE[(v.hand, v.voice)])
            if line.voice == 1 or _symbols_in(line, bar_start, length)
        ]
        for position, line in enumerate(lines):
            if position > 0:
                backup = ET.SubElement(measure, "backup")
                ET.SubElement(backup, "duration").text = str(length)
            _write_voice(measure, line, number, bar_start, length, printed, score)
        if bar == score.bars - 1:
            barline = ET.SubElement(measure, "barline", location="right")
            ET.SubElement(barline, "bar-style").text = "light-heavy"

    buffer = io.BytesIO()
    ET.ElementTree(root).write(buffer, encoding="UTF-8", xml_declaration=True)
    return buffer.getvalue()


def _header(measure: ET.Element, score: DraftScore) -> None:
    meter = score.timeline.meter
    attributes = ET.SubElement(measure, "attributes")
    ET.SubElement(attributes, "divisions").text = str(TICKS)
    key = ET.SubElement(attributes, "key")
    ET.SubElement(key, "fifths").text = str(score.fifths)
    time = ET.SubElement(attributes, "time")
    ET.SubElement(time, "beats").text = str(meter.numerator)
    ET.SubElement(time, "beat-type").text = str(meter.denominator)
    ET.SubElement(attributes, "staves").text = "2"
    for number, sign, line in (("1", "G", "2"), ("2", "F", "4")):
        clef = ET.SubElement(attributes, "clef", number=number)
        ET.SubElement(clef, "sign").text = sign
        ET.SubElement(clef, "line").text = line

    direction = ET.SubElement(measure, "direction", placement="above")
    metronome = ET.SubElement(ET.SubElement(direction, "direction-type"), "metronome")
    ET.SubElement(metronome, "beat-unit").text = "quarter"
    if meter.compound:
        ET.SubElement(metronome, "beat-unit-dot")
        ET.SubElement(metronome, "per-minute").text = str(math.floor(score.bpm * 2 / 3 + 0.5))
    else:
        ET.SubElement(metronome, "per-minute").text = str(score.bpm)
    ET.SubElement(direction, "sound", tempo=str(score.bpm))


def _symbols_in(line: VoiceLine, bar_start: int, length: int) -> list[Symbol]:
    return [s for s in line.symbols if bar_start <= s.start < bar_start + length]


def _write_voice(
    measure: ET.Element,
    line: VoiceLine,
    number: str,
    bar_start: int,
    length: int,
    printed: dict[tuple[str, int], str | None],
    score: DraftScore,
) -> None:
    xml_voice = XML_VOICE[(line.hand, line.voice)]
    staff = STAFF[line.hand]
    rest_index = 0
    cursor = 0
    for symbol in _symbols_in(line, bar_start, length):
        relative = symbol.start - bar_start
        if relative > cursor:
            rest_index = _gap(measure, relative - cursor, number, xml_voice, staff, rest_index)
        if symbol.pitches:
            for index, pitch in enumerate(sorted(symbol.pitches, key=lambda p: p.midi)):
                _write_pitch(measure, symbol, pitch, index == 0, xml_voice, staff, printed, score)
        else:
            rest_index = _rest(measure, symbol, number, xml_voice, staff, rest_index)
        cursor = relative + symbol.duration
    if cursor < length:
        _gap(measure, length - cursor, number, xml_voice, staff, rest_index)


def _gap(
    measure: ET.Element, duration: int, number: str, xml_voice: int, staff: int, rest_index: int
) -> int:
    """A stretch with nothing written: voices 1 and 5 get a rest, others a forward."""
    if xml_voice in (1, 5):
        note = ET.SubElement(measure, "note", id=f"r{number}v{xml_voice}i{rest_index}")
        ET.SubElement(note, "rest")
        ET.SubElement(note, "duration").text = str(duration)
        ET.SubElement(note, "voice").text = str(xml_voice)
        ET.SubElement(note, "staff").text = str(staff)
        return rest_index + 1
    forward = ET.SubElement(measure, "forward")
    ET.SubElement(forward, "duration").text = str(duration)
    ET.SubElement(forward, "voice").text = str(xml_voice)
    ET.SubElement(forward, "staff").text = str(staff)
    return rest_index


def _rest(
    measure: ET.Element,
    symbol: Symbol,
    number: str,
    xml_voice: int,
    staff: int,
    rest_index: int,
) -> int:
    note = ET.SubElement(measure, "note", id=f"r{number}v{xml_voice}i{rest_index}")
    rest = ET.SubElement(note, "rest")
    if symbol.measure_rest:
        rest.set("measure", "yes")
    ET.SubElement(note, "duration").text = str(symbol.duration)
    ET.SubElement(note, "voice").text = str(xml_voice)
    if not symbol.measure_rest:
        ET.SubElement(note, "type").text = symbol.type
        for _ in range(symbol.dots):
            ET.SubElement(note, "dot")
        if symbol.triplet:
            _time_modification(note)
    ET.SubElement(note, "staff").text = str(staff)
    _notations(note, [], _tuplet_marks(symbol, True))
    return rest_index + 1


def _write_pitch(
    measure: ET.Element,
    symbol: Symbol,
    pitch: SymbolPitch,
    first: bool,
    xml_voice: int,
    staff: int,
    printed: dict[tuple[str, int], str | None],
    score: DraftScore,
) -> None:
    note = ET.SubElement(measure, "note", id=pitch.symbol_id)
    if not first:
        ET.SubElement(note, "chord")
    step, alter, octave = spell_pitch(pitch.midi, score.fifths)
    pitch_el = ET.SubElement(note, "pitch")
    ET.SubElement(pitch_el, "step").text = step
    if alter:
        ET.SubElement(pitch_el, "alter").text = str(alter)
    ET.SubElement(pitch_el, "octave").text = str(octave)
    ET.SubElement(note, "duration").text = str(symbol.duration)
    if pitch.tie_stop:
        ET.SubElement(note, "tie", type="stop")
    if pitch.tie_start:
        ET.SubElement(note, "tie", type="start")
    ET.SubElement(note, "voice").text = str(xml_voice)
    ET.SubElement(note, "type").text = symbol.type
    for _ in range(symbol.dots):
        ET.SubElement(note, "dot")
    accidental = printed.get((pitch.symbol_id, pitch.midi))
    if accidental:
        ET.SubElement(note, "accidental").text = accidental
    if symbol.triplet:
        _time_modification(note)
    ET.SubElement(note, "staff").text = str(staff)
    if first:
        for level, value in enumerate(symbol.beams, start=1):
            ET.SubElement(note, "beam", number=str(level)).text = value

    tied = [kind for kind, on in (("stop", pitch.tie_stop), ("start", pitch.tie_start)) if on]
    _notations(note, tied, _tuplet_marks(symbol, first))


def _tuplet_marks(symbol: Symbol, first: bool) -> list[tuple[str, str | None]]:
    """Tuplet start and stop marks; a chord's extra pitches carry none."""
    marks: list[tuple[str, str | None]] = []
    if first and symbol.tuplet_start:
        marks.append(("start", "yes"))
    if first and symbol.tuplet_stop:
        marks.append(("stop", None))
    return marks


def _notations(note: ET.Element, tied: list[str], tuplets: list[tuple[str, str | None]]) -> None:
    if not tied and not tuplets:
        return
    notations = ET.SubElement(note, "notations")
    for kind in tied:
        ET.SubElement(notations, "tied", type=kind)
    for kind, bracket in tuplets:
        tuplet = ET.SubElement(notations, "tuplet", type=kind)
        if bracket:
            tuplet.set("bracket", bracket)


def _time_modification(note: ET.Element) -> None:
    modification = ET.SubElement(note, "time-modification")
    ET.SubElement(modification, "actual-notes").text = "3"
    ET.SubElement(modification, "normal-notes").text = "2"


def _key_alters(fifths: int) -> dict[str, int]:
    alters = dict.fromkeys("CDEFGAB", 0)
    if fifths > 0:
        for step in SHARPS_IN_ORDER[:fifths]:
            alters[step] = 1
    elif fifths < 0:
        for step in FLATS_IN_ORDER[:-fifths]:
            alters[step] = -1
    return alters


def _printed_accidentals(score: DraftScore) -> dict[tuple[str, int], str | None]:
    """Which accidental to print for each pitch, following the key and each bar."""
    key = _key_alters(score.fifths)
    printed: dict[tuple[str, int], str | None] = {}
    for bar in range(score.bars):
        bar_start = score.timeline.bar_start(bar)
        bar_end = bar_start + score.timeline.bar_length(bar)
        for staff in (1, 2):
            state: dict[tuple[str, int], int] = {}
            events = []
            for line in score.voices:
                if STAFF[line.hand] != staff:
                    continue
                xml_voice = XML_VOICE[(line.hand, line.voice)]
                for symbol in line.symbols:
                    if bar_start <= symbol.start < bar_end:
                        for pitch in symbol.pitches:
                            events.append((symbol.start, xml_voice, pitch))
            events.sort(key=lambda e: (e[0], e[1], e[2].midi))
            for _, _, pitch in events:
                step, alter, octave = spell_pitch(pitch.midi, score.fifths)
                if pitch.tie_stop:
                    printed[(pitch.symbol_id, pitch.midi)] = None
                    continue
                current = state.get((step, octave), key[step])
                if alter != current:
                    printed[(pitch.symbol_id, pitch.midi)] = ACCIDENTAL_NAMES[alter]
                    state[(step, octave)] = alter
                else:
                    printed[(pitch.symbol_id, pitch.midi)] = None
    return printed
