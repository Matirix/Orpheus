"""Written notation: bars, note values, rests, ties, beams, keys and pitch names.

Ticks here are relative to the score's origin (the first bar or beat that has
notes). Every bar boundary and every triplet beat edge is a multiple of 6 ticks.
"""

import itertools
import math
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field, replace

from .types import TICKS, BeatGrid, Hand, Meter, Quantized, ScoreNote

MID_BAR_4_4 = 48
HOLD_INTERVAL = 5  # a held bass note sits at least this many semitones below the notes under it
BEAM_LEVELS = {"eighth": 1, "16th": 2}
NORMAL_TYPES = {
    96: ("whole", 0),
    72: ("half", 1),
    48: ("half", 0),
    36: ("quarter", 1),
    24: ("quarter", 0),
    18: ("eighth", 1),
    12: ("eighth", 0),
    6: ("16th", 0),
}
TRIPLET_TYPES = {16: "quarter", 8: "eighth"}
KRUMHANSL_MAJOR = (6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88)
KRUMHANSL_MINOR = (6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17)
STEPS = "FCGDAEB"


@dataclass(frozen=True)
class Timeline:
    meter: Meter
    origin: int  # ticks removed from every start
    pickup: int  # length of the first incomplete bar; 0 if none

    @property
    def first_bar_ticks(self) -> int:
        return self.pickup or self.meter.bar_ticks

    def bar_start(self, index: int) -> int:
        if index == 0:
            return 0
        return self.first_bar_ticks + (index - 1) * self.meter.bar_ticks

    def bar_length(self, index: int) -> int:
        return self.first_bar_ticks if index == 0 else self.meter.bar_ticks

    def bar_at(self, tick: int) -> int:
        if tick < self.first_bar_ticks:
            return 0
        return 1 + (tick - self.first_bar_ticks) // self.meter.bar_ticks

    def offset_in_bar(self, tick: int) -> int:
        """Position from the start of a full bar, so a pickup ends where its full bar would."""
        index = self.bar_at(tick)
        offset = tick - self.bar_start(index)
        if index == 0 and self.pickup:
            offset += self.meter.bar_ticks - self.pickup
        return offset


@dataclass(frozen=True)
class SymbolPitch:
    note_id: str
    symbol_id: str
    midi: int
    tie_stop: bool
    tie_start: bool


@dataclass
class Symbol:
    start: int
    duration: int
    pitches: tuple[SymbolPitch, ...]  # empty means rest
    type: str  # whole, half, quarter, eighth, 16th
    dots: int
    triplet: bool
    measure_rest: bool = False
    beams: tuple[str, ...] = ()  # MusicXML beam values, level 1 first
    tuplet_start: bool = False
    tuplet_stop: bool = False


@dataclass
class VoiceLine:
    hand: Hand
    voice: int
    symbols: list[Symbol]


@dataclass
class DraftScore:
    timeline: Timeline
    voices: list[VoiceLine]
    bars: int
    fifths: int
    bpm: int
    notes: list[ScoreNote] = field(default_factory=list)


def build_timeline(notes: Sequence[ScoreNote], grid: BeatGrid) -> Timeline:
    meter = grid.meter
    bar = meter.bar_ticks
    beat = meter.beat_ticks
    first = min(note.start for note in notes)
    base = grid.bar_offset * beat
    bar_start = base + ((first - base) // bar) * bar
    if (first - bar_start) * 2 < bar:
        return Timeline(meter, origin=bar_start, pickup=0)
    origin = (first // beat) * beat
    return Timeline(meter, origin=origin, pickup=bar_start + bar - origin)


def split_span(
    start: int,
    end: int,
    timeline: Timeline,
    triplet_beats: frozenset[int],
    *,
    rest: bool,
) -> list[tuple[int, int, bool]]:
    """Cut [start, end) into legal note values. Returns (start, length, triplet) pieces."""
    beat = timeline.meter.beat_ticks
    cuts = {start, end}
    index = timeline.bar_at(start)
    while timeline.bar_start(index) < end:
        if timeline.bar_start(index) > start:
            cuts.add(timeline.bar_start(index))
        index += 1
    for triplet in triplet_beats:
        for edge in (triplet * beat, (triplet + 1) * beat):
            if start < edge < end:
                cuts.add(edge)

    points = sorted(cuts)
    pieces: list[tuple[int, int, bool]] = []
    for a, b in itertools.pairwise(points):
        pos = a
        while pos < b:
            length, triplet = _next_piece(pos, b - pos, timeline, triplet_beats, rest=rest)
            pieces.append((pos, length, triplet))
            pos += length
    return pieces


def _next_piece(
    pos: int, remaining: int, timeline: Timeline, triplet_beats: frozenset[int], *, rest: bool
) -> tuple[int, bool]:
    meter = timeline.meter
    beat = meter.beat_ticks
    beat_start = (pos // beat) * beat
    if pos // beat in triplet_beats:
        within = pos - beat_start
        if within == 0 and remaining >= beat:
            return beat, False
        if within % 8 == 0:
            if within <= 8 and remaining >= 16:
                return 16, True
            if remaining >= 8:
                return 8, True
        raise AssertionError(f"no note value fits {pos}..{pos + remaining}")

    offset = timeline.offset_in_bar(pos)
    on_beat = offset % beat == 0
    if meter.compound:
        if on_beat:
            lengths = (72, 36, 24, 12, 6) if offset % 72 == 0 else (36, 24, 12, 6)
        else:
            lengths = (24, 12, 6)
    elif on_beat:
        lengths = (96, 48, 24, 12, 6) if rest else (96, 72, 48, 36, 24, 18, 12, 6)
    else:
        lengths = (12, 6) if rest else (18, 12, 6)

    for length in lengths:
        if length > remaining:
            continue
        if not on_beat and pos + length > beat_start + beat:
            continue
        is_4_4 = meter.numerator == 4 and meter.denominator == 4
        if is_4_4 and offset < MID_BAR_4_4 < offset + length and offset != 0:
            continue
        return length, False
    raise AssertionError(f"no note value fits {pos}..{pos + remaining}")


def note_type(length: int, triplet: bool) -> tuple[str, int]:
    """MusicXML type and dot count for a piece."""
    if triplet:
        return TRIPLET_TYPES[length], 0
    return NORMAL_TYPES[length]


def add_beams(symbols: list[Symbol], timeline: Timeline) -> None:
    """Beam runs of eighths and 16ths within each beat of a voice."""
    beat = timeline.meter.beat_ticks
    runs: list[list[Symbol]] = []
    current: list[Symbol] = []
    current_key: tuple[int, int] | None = None
    for symbol in sorted(symbols, key=lambda s: s.start):
        key = (timeline.bar_at(symbol.start), timeline.offset_in_bar(symbol.start) // beat)
        beamable = bool(symbol.pitches) and symbol.type in BEAM_LEVELS
        if beamable and current and key == current_key:
            current.append(symbol)
            continue
        if current:
            runs.append(current)
        current = [symbol] if beamable else []
        current_key = key
    if current:
        runs.append(current)

    for run in runs:
        if len(run) < 2:
            continue
        for level in (1, 2):
            _beam_level(run, level)


def _beam_level(run: list[Symbol], level: int) -> None:
    i = 0
    while i < len(run):
        if BEAM_LEVELS[run[i].type] < level:
            i += 1
            continue
        j = i
        while j + 1 < len(run) and BEAM_LEVELS[run[j + 1].type] >= level:
            j += 1
        span = run[i : j + 1]
        if len(span) >= 2:
            for k, symbol in enumerate(span):
                value = "begin" if k == 0 else "end" if k == len(span) - 1 else "continue"
                symbol.beams = (*symbol.beams, value)
        elif level == 2:
            hook = "forward hook" if i == 0 else "backward hook"
            run[i].beams = (*run[i].beams, hook)
        i = j + 1


def _mark_tuplets(symbols: list[Symbol], timeline: Timeline) -> None:
    beat = timeline.meter.beat_ticks
    by_beat: dict[int, list[Symbol]] = {}
    for symbol in symbols:
        if symbol.triplet:
            by_beat.setdefault(symbol.start // beat, []).append(symbol)
    for group in by_beat.values():
        group[0].tuplet_start = True
        group[-1].tuplet_stop = True


def estimate_fifths(notes: Sequence[tuple[int, float]]) -> int:
    """Sharps (positive) or flats (negative) of the key that best fits the notes."""
    if len(notes) < 8:
        return 0
    weights = [0.0] * 12
    for midi, weight in notes:
        weights[midi % 12] += weight
    if max(weights) == min(weights):
        return 0
    candidates = []
    for minor in (False, True):
        profile = KRUMHANSL_MINOR if minor else KRUMHANSL_MAJOR
        for tonic in range(12):
            rotated = [profile[(pc - tonic) % 12] for pc in range(12)]
            correlation = _pearson(weights, rotated)
            fifths = _key_fifths(tonic, minor)
            candidates.append((-round(correlation, 9), abs(fifths), minor, tonic, fifths))
    return min(candidates)[4]


def _key_fifths(tonic: int, minor: bool) -> int:
    if minor:
        tonic = (tonic + 3) % 12
    fifths = tonic * 7 % 12
    return fifths - 12 if fifths > 6 else fifths


def _pearson(xs: Sequence[float], ys: Sequence[float]) -> float:
    n = len(xs)
    mean_x = sum(xs) / n
    mean_y = sum(ys) / n
    covariance = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys, strict=False))
    var_x = sum((x - mean_x) ** 2 for x in xs)
    var_y = sum((y - mean_y) ** 2 for y in ys)
    if var_x == 0 or var_y == 0:
        return 0.0
    return covariance / math.sqrt(var_x * var_y)


def spell_pitch(midi: int, fifths: int) -> tuple[str, int, int]:
    """Step, alter and octave for a MIDI pitch in the key with `fifths`."""
    for position in range(fifths - 3, fifths + 9):
        if (7 * position) % 12 == midi % 12:
            break
    alter = (position + 1) // 7
    step = STEPS[(position + 1) % 7]
    octave = (midi - alter) // 12 - 1
    return step, alter, octave


def notate(quantized: Quantized, grid: BeatGrid) -> DraftScore:
    timeline = build_timeline(quantized.notes, grid)
    origin = timeline.origin
    beat = timeline.meter.beat_ticks
    triplets = frozenset(b - origin // beat for b in quantized.triplet_beats)
    notes = [
        replace(n, start=n.start - origin, release=n.release - origin) for n in quantized.notes
    ]
    _hold_bass_notes(notes, timeline)

    # Both main voices always exist, so a silent hand still gets its measure rests.
    lines: dict[tuple[str, int], list[ScoreNote]] = {("left", 1): [], ("right", 1): []}
    for note in notes:
        lines.setdefault((note.hand, note.voice), []).append(note)

    voices: list[VoiceLine] = []
    weighted: list[tuple[int, float]] = []
    last_end = 0
    for (hand, voice), line_notes in sorted(lines.items()):
        symbols: list[Symbol] = []
        for group_start, group in _groups_by_start(line_notes):
            if voice == 2:
                following = _next_start(line_notes, group_start)
                end = _held_end(group, group_start, following, timeline, triplets)
            else:
                # A held bass note also ends the note before it in voice 1.
                hand_notes = [n for n in notes if n.hand == hand]
                following = _next_start(hand_notes, group_start)
                end = _written_end(group, group_start, following, timeline, triplets)
            for note in group:
                weighted.append((note.source.midi, end - group_start))
            symbols.extend(_note_symbols(group, group_start, end, timeline, triplets))
            last_end = max(last_end, end)
        symbols.sort(key=lambda s: s.start)
        voices.append(VoiceLine(hand=hand, voice=voice, symbols=symbols))

    bars = timeline.bar_at(max(last_end - 1, 0)) + 1
    for line in voices:
        if line.voice == 1:
            line.symbols = _with_rests(line.symbols, bars, timeline, triplets)
        add_beams(line.symbols, timeline)
        _mark_tuplets(line.symbols, timeline)

    fifths = estimate_fifths(weighted)
    bpm = math.floor(60 / grid.median_interval * beat / TICKS + 0.5)
    bpm = min(400, max(20, bpm))
    return DraftScore(
        timeline=timeline, voices=voices, bars=bars, fifths=fifths, bpm=bpm, notes=notes
    )


def _groups_by_start(notes: Iterable[ScoreNote]) -> list[tuple[int, list[ScoreNote]]]:
    groups: dict[int, list[ScoreNote]] = {}
    for note in notes:
        groups.setdefault(note.start, []).append(note)
    return [(start, sorted(groups[start], key=lambda n: n.source.midi)) for start in sorted(groups)]


def _next_start(notes: Sequence[ScoreNote], start: int) -> int | None:
    later = [n.start for n in notes if n.start > start]
    return min(later) if later else None


def _written_end(
    group: list[ScoreNote],
    start: int,
    limit: int | None,
    timeline: Timeline,
    triplets: frozenset[int],
) -> int:
    latest = max(n.release for n in group)
    if limit is None:
        limit = _bar_end(timeline, max(start, latest - 1))
    end = limit
    gap = limit - latest
    if latest <= limit - 12 and gap >= (limit - start) / 2:
        end = _rounded_release(start, latest, limit, timeline, triplets)
    return end


def _held_end(
    group: list[ScoreNote],
    start: int,
    following: int | None,
    timeline: Timeline,
    triplets: frozenset[int],
) -> int:
    """A held bass note lasts until its release, the end of its bar, or the next held note."""
    limit = _bar_end(timeline, start)
    if following is not None:
        limit = min(limit, following)
    return _rounded_release(start, max(n.release for n in group), limit, timeline, triplets)


def _rounded_release(
    start: int, latest: int, limit: int, timeline: Timeline, triplets: frozenset[int]
) -> int:
    beat = timeline.meter.beat_ticks
    step = 8 if latest // beat in triplets else 6
    rounded = math.floor(latest / step + 0.5) * step
    min_step = 8 if start // beat in triplets else 6
    return min(max(rounded, start + min_step), limit)


def _bar_end(timeline: Timeline, tick: int) -> int:
    bar = timeline.bar_at(tick)
    return timeline.bar_start(bar) + timeline.bar_length(bar)


def _hold_bass_notes(notes: list[ScoreNote], timeline: Timeline) -> None:
    """Move clear, sustained left-hand bass notes to voice 2. Changes `notes` in place."""
    beat = timeline.meter.beat_ticks
    left: dict[int, list[ScoreNote]] = {}
    for note in notes:
        if note.hand == "left" and note.voice == 1:
            left.setdefault(note.start, []).append(note)
    starts = sorted(left)

    # Pass 1: every rule except the limit set by the next held note.
    candidates: list[ScoreNote] = []
    for i, start in enumerate(starts[:-1]):
        bass = min(left[start], key=lambda n: n.source.midi)
        if bass.release < starts[i + 1] + beat:
            continue
        if _holds(bass, min(bass.release, _bar_end(timeline, start)), left, starts):
            candidates.append(bass)

    # Pass 2: test each candidate again, with the next candidate as its limit.
    held: list[ScoreNote] = []
    for k, bass in enumerate(candidates):
        limit = min(bass.release, _bar_end(timeline, bass.start))
        if k + 1 < len(candidates):
            limit = min(limit, candidates[k + 1].start)
        if _holds(bass, limit, left, starts):
            held.append(bass)

    for bass in held:
        bass.voice = 2


def _holds(
    bass: ScoreNote, limit: int, left: dict[int, list[ScoreNote]], starts: list[int]
) -> bool:
    """At least two left-hand groups start during the hold, all at least HOLD_INTERVAL higher."""
    inside = [start for start in starts if bass.start < start < limit]
    if len(inside) < 2:
        return False
    return all(
        n.source.midi >= bass.source.midi + HOLD_INTERVAL for start in inside for n in left[start]
    )


def _note_symbols(
    group: list[ScoreNote],
    start: int,
    end: int,
    timeline: Timeline,
    triplets: frozenset[int],
) -> list[Symbol]:
    pieces = split_span(start, end, timeline, triplets, rest=False)
    symbols: list[Symbol] = []
    for index, (piece_start, length, triplet) in enumerate(pieces):
        kind, dots = note_type(length, triplet)
        pitches = tuple(
            SymbolPitch(
                note_id=note.source.id,
                symbol_id=note.source.id if index == 0 else f"{note.source.id}t{index}",
                midi=note.source.midi,
                tie_stop=index > 0,
                tie_start=index < len(pieces) - 1,
            )
            for note in group
        )
        symbols.append(Symbol(piece_start, length, pitches, kind, dots, triplet))
    return symbols


def _with_rests(
    symbols: list[Symbol], bars: int, timeline: Timeline, triplets: frozenset[int]
) -> list[Symbol]:
    """Fill every empty bar with a measure rest, and every gap with rests."""
    result: list[Symbol] = []
    for index in range(bars):
        bar_start = timeline.bar_start(index)
        bar_end = bar_start + timeline.bar_length(index)
        inside = [s for s in symbols if bar_start <= s.start < bar_end]
        if not inside:
            length = timeline.bar_length(index)
            result.append(Symbol(bar_start, length, (), "whole", 0, False, measure_rest=True))
            continue
        cursor = bar_start
        for symbol in inside:
            if symbol.start > cursor:
                result.extend(_rests(cursor, symbol.start, timeline, triplets))
            cursor = max(cursor, symbol.start + symbol.duration)
            result.append(symbol)
        if cursor < bar_end:
            result.extend(_rests(cursor, bar_end, timeline, triplets))
    return result


def _rests(start: int, end: int, timeline: Timeline, triplets: frozenset[int]) -> list[Symbol]:
    rests = []
    for piece_start, length, triplet in split_span(start, end, timeline, triplets, rest=True):
        kind, dots = note_type(length, triplet)
        rests.append(Symbol(piece_start, length, (), kind, dots, triplet))
    return rests
