"""Which hand plays each note. Part A splits at middle C; the user can override any note."""

from collections.abc import Mapping

from .types import Hand, ScoreNote

MIDDLE_C = 60


def assign_hands(notes: list[ScoreNote], overrides: Mapping[str, Hand]) -> None:
    by_id = {}
    for note in notes:
        note.hand = "right" if note.source.midi >= MIDDLE_C else "left"
        by_id[note.source.id] = note
    for note_id, hand in overrides.items():
        if note_id in by_id:
            by_id[note_id].hand = hand
