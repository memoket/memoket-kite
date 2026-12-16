"""Note storage, receipts, integrity checks and recovery."""

from memoket_kite.errors import StorageError


class DamagedMemory(StorageError):
    """An unreadable memory that a validated snapshot can replace."""
