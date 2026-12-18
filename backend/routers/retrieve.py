from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
import traceback
import asyncio
from time import perf_counter

from core.security import verify_internal_secret
from core.db import database_connection_mode
from core.embeddings import embed_query
from core.retrieval import retrieve_chunks
from core.reranking import rerank_chunks

router = APIRouter()

class RetrieveRequest(BaseModel):
    workspace_id: str
    query: str = Field(..., min_length=1)
    top_k: int = Field(default=5, ge=1, le=20)

@router.post("/retrieve", dependencies=[Depends(verify_internal_secret)])
async def retrieve_documents(req: RetrieveRequest):
    if not req.query.strip():
        raise HTTPException(status_code=400, detail="Query cannot be empty")
        
    try:
        timings_ms = {}
        # 1. Embed the user's query
        phase_started = perf_counter()
        query_embedding = await asyncio.to_thread(embed_query, req.query)
        timings_ms["embedding_ms"] = round((perf_counter() - phase_started) * 1000, 2)
        
        # 2. Retrieve relevant chunks from the database (requesting 2x for reranking candidates)
        phase_started = perf_counter()
        def record_db_timing(name: str, duration_ms: float) -> None:
            timings_ms[name] = round(duration_ms, 2)

        chunks = await retrieve_chunks(
            workspace_id=req.workspace_id,
            query_embedding=query_embedding,
            top_k=req.top_k * 2,
            on_timing=record_db_timing,
        )
        timings_ms["vector_search_ms"] = round((perf_counter() - phase_started) * 1000, 2)
        
        # 3. Rerank chunks using Reciprocal Rank Fusion
        phase_started = perf_counter()
        final_chunks = rerank_chunks(req.query, chunks, req.top_k)
        timings_ms["rerank_ms"] = round((perf_counter() - phase_started) * 1000, 2)
        
        # 4. Return the chunks
        return {
            "chunks": final_chunks,
            "timings_ms": timings_ms,
            "db_connection_mode": database_connection_mode(),
        }
        
    except HTTPException:
        raise
    except Exception as e:
        print(f"Error during retrieval: {e}")
        traceback.print_exc()
        raise HTTPException(status_code=500, detail="An error occurred during retrieval")
