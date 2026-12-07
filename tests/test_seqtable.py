"""§5 wire format: pack/unpack round-trip and malformed-payload rejection."""

import pytest

from tbctl.crc import crc16_ccitt_false
from tbctl.hw.registers_gen import FIFO_ALLOCATE_BYTES, MAX_STEPS
from tbctl.seqtable import Step, StepTable, TableFormatError


def table() -> StepTable:
    return StepTable(
        dio_inhibit=0xFF80,
        safe_word=0x0000,
        igniter_guard_ms=2000,
        igniter_mask=0x0040,
        steps=(Step(0, 0x0010), Step(2000, 0x0000), Step(2500, 0x0041)),
        abort=(Step(0, 0x0000), Step(100, 0x0010)),
    )


def test_roundtrip():
    t = table()
    raw = t.pack()
    assert len(raw) == 18 + 5 * 8 + 2
    assert StepTable.unpack(raw) == t


def test_crc_is_ccitt_false_over_payload():
    t = table()
    raw = t.pack()
    assert int.from_bytes(raw[-2:], "little") == crc16_ccitt_false(raw[:-2]) == t.crc16


def test_u16_words_little_endian():
    words = table().to_u16_words()
    raw = table().pack()
    assert len(words) == len(raw) // 2
    assert words[0] == 3  # n_steps
    assert words[1] == 2  # n_abort_steps


def test_corrupted_byte_rejected():
    raw = bytearray(table().pack())
    raw[15] ^= 0x01
    with pytest.raises(TableFormatError, match="CRC mismatch"):
        StepTable.unpack(bytes(raw))


def test_truncated_rejected():
    raw = table().pack()
    with pytest.raises(TableFormatError):
        StepTable.unpack(raw[:-4])


def test_non_monotonic_rejected():
    with pytest.raises(TableFormatError, match="monotonic"):
        StepTable(0, 0, 0, 0, steps=(Step(100, 0), Step(50, 0)))


def test_guard_without_mask_rejected():
    with pytest.raises(TableFormatError, match="igniter_mask"):
        StepTable(0, 0, igniter_guard_ms=100, igniter_mask=0)


def test_too_many_steps_rejected():
    steps = tuple(Step(i * 2, 0) for i in range(MAX_STEPS + 1))
    with pytest.raises(TableFormatError, match="exceeds"):
        StepTable(0, 0, 0, 0, steps=steps)


def test_max_size_fits_fifo():
    steps = tuple(Step(i * 2, 0x3FFFFF) for i in range(MAX_STEPS))
    t = StepTable(0, 0, 0, 0, steps=steps, abort=steps)
    assert len(t.pack()) <= FIFO_ALLOCATE_BYTES


def test_22_bit_words_roundtrip():
    t = StepTable(
        dio_inhibit=0x0FFF00,
        safe_word=0x200000,
        igniter_guard_ms=500,
        igniter_mask=0x100000,
        steps=(Step(0, 0x3FFFFF), Step(10, 0x0F0000)),
        abort=(Step(0, 0x200000),),
    )
    assert StepTable.unpack(t.pack()) == t


def test_word_above_22_bits_rejected():
    with pytest.raises(TableFormatError, match="22-bit"):
        Step(0, 0x400000)
    with pytest.raises(TableFormatError, match="safe_word"):
        StepTable(0, 0x400000, 0, 0)
