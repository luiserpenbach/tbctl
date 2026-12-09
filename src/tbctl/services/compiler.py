"""Sequence compiler (spec §4.2): validated Sequence + ChannelMap -> StepTable.

Expands sparse per-tag steps into full-state dio words (D7) with
carry-forward from safe_word, and enforces every §4.2 rule that needs word
expansion:

  - final main-table state must equal safe_word, unless the sequence sets
    `allow_unsafe_end: true` (then it becomes a loud warning)
  - the abort table's final state must equal safe_word — always a hard error
  - static igniter on-time within the table must not exceed max_on_ms
    (the Lua guard is the dynamic backstop, D9)
"""

from __future__ import annotations

from dataclasses import dataclass, field

from tbctl.config.models import (
    MAX_SEQUENCE_S,
    OUTPUT_WORD_MASK,
    ChannelMap,
    Sequence,
    cross_validate_sequence,
    output_bit,
)
from tbctl.hw.registers_gen import MIN_STEP_SPACING_MS
from tbctl.seqtable import Step, StepTable


class CompileError(Exception):
    """Sequence failed to compile. str() lists every problem found."""

    def __init__(self, errors: list[str]):
        self.errors = errors
        super().__init__("\n".join(errors))


@dataclass
class CompiledSequence:
    name: str
    table: StepTable
    duration_ms: int
    abort_duration_ms: int
    warnings: list[str] = field(default_factory=list)

    def report(self) -> dict:
        return {
            "name": self.name,
            "n_steps": len(self.table.steps),
            "n_abort_steps": len(self.table.abort),
            "duration_ms": self.duration_ms,
            "abort_duration_ms": self.abort_duration_ms,
            "safe_word": self.table.safe_word,
            "dio_inhibit": self.table.dio_inhibit,
            "igniter_guard_ms": self.table.igniter_guard_ms,
            "igniter_mask": self.table.igniter_mask,
            "crc16": self.table.crc16,
            "size_bytes": len(self.table.pack()),
            # 1-based numbers of the steps that wait for a confirmation; the
            # durations above do not include those waits
            "confirm_steps": [i + 1 for i, s in enumerate(self.table.steps) if s.hold],
            "warnings": self.warnings,
        }


def _expand(
    seq_steps, chmap: ChannelMap, initial_word: int, what: str, errors: list[str]
) -> list[Step]:
    """Sparse steps -> full-state words with carry-forward (D7)."""
    word = initial_word
    out: list[Step] = []
    prev_t_ms: int | None = None
    for i, step in enumerate(seq_steps):
        t_ms = round(step.t * 1000.0)
        if prev_t_ms is not None:
            if t_ms < prev_t_ms:
                errors.append(f"{what}[{i}]: t not monotonic at ms resolution")
            elif t_ms - prev_t_ms < MIN_STEP_SPACING_MS:
                errors.append(
                    f"{what}[{i}]: {t_ms - prev_t_ms} ms after previous step "
                    f"(min {MIN_STEP_SPACING_MS} ms)"
                )
        prev_t_ms = t_ms
        for tag, value in step.set.items():
            ch = chmap.by_tag(tag)
            bit = output_bit(ch.hw)
            active = value in ("open", "on")
            level = chmap.active_level(ch) if active else 1 - chmap.active_level(ch)
            word = (word | (1 << bit)) if level else (word & ~(1 << bit))
        hold = getattr(step, "confirm", None) is not None
        out.append(Step(t_ms, word & OUTPUT_WORD_MASK, hold))
    return out


def _max_igniter_on_ms(steps: list[Step], end_ms: int, igniter_mask: int) -> int:
    """Longest continuous igniter-high interval implied by the table."""
    longest = 0
    on_since: int | None = None
    for s in steps:
        if s.dio_word & igniter_mask:
            if on_since is None:
                on_since = s.t_ms
        elif on_since is not None:
            longest = max(longest, s.t_ms - on_since)
            on_since = None
    if on_since is not None:
        longest = max(longest, end_ms - on_since)
    return longest


def _off_default(word: int, safe_word: int, chmap: ChannelMap) -> str:
    """Outputs whose state in `word` differs from the default, e.g. "V-OX-01 open"."""
    parts: list[str] = []
    for ch in chmap.outputs():
        bit = output_bit(ch.hw)
        if not ((word ^ safe_word) >> bit) & 1:
            continue
        active = ((word >> bit) & 1) == chmap.active_level(ch)
        if getattr(ch, "kind", "") == "igniter":
            state = "on" if active else "off"
        else:
            state = "open" if active else "closed"
        parts.append(f"{getattr(ch, 'name', '') or ch.tag} {state}")
    return ", ".join(parts) or "outputs away from their default"


def compile_sequence(seq: Sequence, chmap: ChannelMap) -> CompiledSequence:
    errors = list(cross_validate_sequence(seq, chmap))
    if errors:
        raise CompileError(errors)

    safe_word = chmap.safe_word()
    warnings: list[str] = []

    main = _expand(seq.steps, chmap, safe_word, "steps", errors)
    abort = _expand(seq.abort, chmap, safe_word, "abort", errors)
    if errors:
        raise CompileError(errors)

    duration_ms = main[-1].t_ms if main else 0
    abort_duration_ms = abort[-1].t_ms if abort else 0
    max_duration_ms = round((seq.max_duration_s or MAX_SEQUENCE_S) * 1000.0)
    if duration_ms > max_duration_ms:
        errors.append(f"duration {duration_ms} ms exceeds max_duration_s")

    # end-state safety
    if main and main[-1].dio_word != safe_word:
        if seq.allow_unsafe_end:
            warnings.append(
                f"The sequence ends with {_off_default(main[-1].dio_word, safe_word, chmap)} "
                "(allowed by Allow unsafe end)."
            )
        else:
            errors.append(
                f"The sequence ends with {_off_default(main[-1].dio_word, safe_word, chmap)}. "
                "Return it to its default in the last step, or tick Allow unsafe end."
            )
    if abort and abort[-1].dio_word != safe_word:
        errors.append(
            "The abort sequence must end with every output in its default state, but "
            f"ends with {_off_default(abort[-1].dio_word, safe_word, chmap)}."
        )

    # igniter guard (D9)
    igniters = chmap.igniter_channels()
    igniter_mask = 0
    igniter_guard_ms = 0
    for sc in igniters:
        igniter_mask |= 1 << output_bit(sc.hw)
    if igniter_mask:
        igniter_guard_ms = min(sc.max_on_ms for sc in igniters)
        for what, steps, end in (("steps", main, duration_ms), ("abort", abort, abort_duration_ms)):
            on_ms = _max_igniter_on_ms(steps, end, igniter_mask)
            if on_ms > igniter_guard_ms:
                errors.append(
                    f"{what}: igniter on for {on_ms} ms in table, exceeds max_on_ms {igniter_guard_ms}"
                )
        # a confirmation can take any time: the igniter must be off while waiting
        for i, s in enumerate(main):
            before = main[i - 1].dio_word if i else safe_word
            if s.hold and (before & igniter_mask) != (safe_word & igniter_mask):
                errors.append(
                    f"steps[{i}]: the igniter is on while the sequence waits for the "
                    "confirmation. Switch it off in an earlier step."
                )

    if errors:
        raise CompileError(errors)

    table = StepTable(
        dio_inhibit=chmap.dio_inhibit(),
        safe_word=safe_word,
        igniter_guard_ms=igniter_guard_ms,
        igniter_mask=igniter_mask,
        steps=tuple(main),
        abort=tuple(abort),
    )
    return CompiledSequence(seq.name, table, duration_ms, abort_duration_ms, warnings)
