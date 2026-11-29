"""The data the rhythm steps pass to each other, and the rules for user corrections."""

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any, Literal

TICKS = 24
VERSION = 1
Hand = Literal["left", "right"]
GridMode = Literal["auto", "straight", "triplet"]
ALLOWED_METERS = frozenset({(2, 4), (3, 4), (4, 4), (5, 4), (6, 8), (9, 8), (12, 8)})
MAX_HAND_CHANGES = 20_000
_HAND_KEY = re.compile(r"n(0|[1-9][0-9]*)")


class RhythmError(ValueError):
    """The analysis cannot be turned into a score. The message can be shown to the user."""


@dataclass(frozen=True)
class PerfNote:
    index: int
    onset: float  # seconds
    offset: float  # seconds
    midi: int
    velocity: int

    @property
    def id(self) -> str:
        return f"n{self.index}"


@dataclass(frozen=True)
class BeatTrack:
    beats: tuple[float, ...]
    downbeats: tuple[float, ...]
    source: Literal["beat_this", "librosa"]


@dataclass(frozen=True)
class Meter:
    numerator: int
    denominator: int

    @property
    def compound(self) -> bool:
        return self.denominator == 8

    @property
    def beat_ticks(self) -> int:
        return 36 if self.compound else 24

    @property
    def beats_per_bar(self) -> int:
        return self.numerator // 3 if self.compound else self.numerator

    @property
    def bar_ticks(self) -> int:
        return self.beat_ticks * self.beats_per_bar


@dataclass(frozen=True)
class Corrections:
    tempo_factor: float = 1
    downbeat_shift: int = 0
    meter: Meter | None = None
    grid: GridMode = "auto"
    hands: Mapping[str, Hand] = field(default_factory=dict)

    @classmethod
    def from_json(cls, value: object) -> "Corrections":
        """Read the C8 shape. Anything unexpected raises RhythmError."""
        if not isinstance(value, dict):
            raise RhythmError("The corrections are not valid.")
        expected = {"tempo_factor", "downbeat_shift", "meter", "grid", "hands"}
        if set(value) != expected:
            raise RhythmError("The corrections are not valid.")
        tempo = _number(value["tempo_factor"])
        if tempo not in (0.5, 1, 2):
            raise RhythmError("The tempo must be half, normal or double.")
        shift = value["downbeat_shift"]
        if not _is_int(shift) or not 0 <= shift <= 11:
            raise RhythmError("The bar line must be between 0 and 11.")
        meter = _meter_from_json(value["meter"])
        grid = value["grid"]
        if grid not in ("auto", "straight", "triplet"):
            raise RhythmError("The rhythm setting is not valid.")
        return cls(
            tempo_factor=tempo,
            downbeat_shift=shift,
            meter=meter,
            grid=grid,
            hands=_hands_from_json(value["hands"]),
        )

    def to_json(self) -> dict[str, object]:
        meter = None
        if self.meter is not None:
            meter = {"numerator": self.meter.numerator, "denominator": self.meter.denominator}
        return {
            "tempo_factor": self.tempo_factor,
            "downbeat_shift": self.downbeat_shift,
            "meter": meter,
            "grid": self.grid,
            "hands": dict(self.hands),
        }


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _number(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise RhythmError("The tempo must be half, normal or double.")
    return float(value)


def _meter_from_json(value: Any) -> Meter | None:
    if value is None:
        return None
    if not isinstance(value, dict) or set(value) != {"numerator", "denominator"}:
        raise RhythmError("The time signature is not valid.")
    numerator, denominator = value["numerator"], value["denominator"]
    if not (_is_int(numerator) and _is_int(denominator)):
        raise RhythmError("The time signature is not valid.")
    if (numerator, denominator) not in ALLOWED_METERS:
        raise RhythmError("That time signature is not supported.")
    return Meter(numerator, denominator)


def _hands_from_json(value: object) -> dict[str, Hand]:
    if not isinstance(value, dict) or len(value) > MAX_HAND_CHANGES:
        raise RhythmError("The hand choices are not valid.")
    hands: dict[str, Hand] = {}
    for key, hand in value.items():
        if not _HAND_KEY.fullmatch(key) or hand not in ("left", "right"):
            raise RhythmError("The hand choices are not valid.")
        hands[key] = hand
    return hands


@dataclass(frozen=True)
class BeatGrid:
    times: tuple[float, ...]  # tracked beats, strictly increasing
    bar_offset: int  # a bar starts where (beat_index - bar_offset) % beats_per_bar == 0
    meter: Meter
    meter_confident: bool
    median_interval: float  # before adding beats at either end


@dataclass
class ScoreNote:
    source: PerfNote
    start: int  # ticks from times[0] until build_timeline moves the origin
    release: int  # ticks; suggests a length
    hand: Hand = "right"
    voice: int = 1


@dataclass(frozen=True)
class Quantized:
    notes: list[ScoreNote]
    triplet_beats: frozenset[int]  # tracked beat indexes
    dropped_duplicates: int
