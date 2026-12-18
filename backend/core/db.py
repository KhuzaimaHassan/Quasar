import asyncpg  # type: ignore[import-untyped]
from typing import AsyncGenerator
from urllib.parse import urlsplit
from .config import settings

pool: asyncpg.Pool | None = None


def database_connection_mode(dsn: str = settings.DATABASE_URL) -> str:
    """Return a coarse Supabase connection type without exposing host credentials."""
    try:
        parsed = urlsplit(dsn)
        host = (parsed.hostname or "").lower()
        port = parsed.port
    except ValueError:
        return "other"

    if host.endswith(".pooler.supabase.com"):
        if port == 5432:
            return "session_pooler"
        if port == 6543:
            return "transaction_pooler"
    if host.startswith("db.") and host.endswith(".supabase.co") and port == 5432:
        return "direct"
    return "other"

async def init_db_pool():
    global pool
    pool = await asyncpg.create_pool(
        dsn=settings.DATABASE_URL,
        min_size=settings.DATABASE_POOL_MIN_SIZE,
        max_size=settings.DATABASE_POOL_MAX_SIZE,
        statement_cache_size=0
    )

async def close_db_pool():
    global pool
    if pool:
        await pool.close()

async def get_db() -> AsyncGenerator[asyncpg.Connection, None]:
    if pool is None:
        raise RuntimeError("Database pool is not initialized")
    async with pool.acquire() as connection:
        yield connection
