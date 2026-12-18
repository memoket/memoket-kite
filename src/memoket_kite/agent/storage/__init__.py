"""SQLite notes, receipts and recovery files.

A legacy .xml memory path names a sibling of the writable SQLite database.
Governed XML represents its rows for validation and interchange. Attached
engine XML accepts conversation appends and exposes read-only note rows.
"""

from memoket_kite.errors import StorageError


class DamagedMemory(StorageError):
    """An unreadable memory that a validated snapshot can replace."""
