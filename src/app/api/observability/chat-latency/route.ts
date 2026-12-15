import { auth } from '@clerk/nextjs/server'
import { NextResponse, after } from 'next/server'
import { z } from 'zod'
import { db } from '@/lib/db'
import { isTracingEnabled, traceChatClientLatency } from '@/lib/langsmith'

const clientLatencySchema = z.object({
  generationId: z.string().uuid(),
  sendToResponseHeadersMs: z.number().int().min(0).max(180_000),
  sendToFirstVisibleTextMs: z.number().int().min(0).max(180_000).nullable(),
  sendToResponseEndMs: z.number().int().min(0).max(180_000),
  outcome: z.enum(['stream_ended', 'error', 'empty']),
}).strict().refine(value =>
  value.sendToResponseHeadersMs <= value.sendToResponseEndMs &&
  (value.sendToFirstVisibleTextMs === null || value.sendToFirstVisibleTextMs <= value.sendToResponseEndMs),
)

/** Accept one small, owner-verified timing event per generation; never return ownership information. */
export async function POST(req: Request) {
  if (!isTracingEnabled) return new NextResponse(null, { status: 204 })
  const contentLength = Number(req.headers.get('content-length') || 0)
  if (contentLength > 2048) return new NextResponse(null, { status: 204 })

  try {
    const { userId: clerkId } = await auth()
    if (!clerkId) return new NextResponse(null, { status: 204 })
    const user = await db.user.findUnique({ where: { clerkId }, select: { id: true } })
    if (!user) return new NextResponse(null, { status: 204 })

    const rawBody = await req.text()
    if (rawBody.length > 2048) return new NextResponse(null, { status: 204 })
    const body = JSON.parse(rawBody)
    const input = clientLatencySchema.safeParse(body)
    if (!input.success) return new NextResponse(null, { status: 204 })

    const clientLatency = {
      sendToResponseHeadersMs: input.data.sendToResponseHeadersMs,
      sendToFirstVisibleTextMs: input.data.sendToFirstVisibleTextMs,
      sendToResponseEndMs: input.data.sendToResponseEndMs,
      outcome: input.data.outcome,
    }
    const rows = await db.$queryRaw<{ workspaceId: string | null; modelId: string | null }[]>`
      UPDATE "messages" m
      SET "metadata" = jsonb_set(
        COALESCE(m."metadata", '{}'::jsonb),
        '{generation,clientLatency}',
        ${JSON.stringify(clientLatency)}::jsonb,
        true
      )
      FROM "conversations" c
      WHERE c."id" = m."conversationId" AND c."userId" = ${user.id}
        AND m."role" = 'user'
        AND m."metadata"->'generation'->>'id' = ${input.data.generationId}
        AND NOT (m."metadata"->'generation' ? 'clientLatency')
      RETURNING c."workspaceId", m."metadata"->'generation'->>'modelId' AS "modelId"
    `

    const row = rows[0]
    if (row) {
      after(() => traceChatClientLatency(input.data.generationId, {
        ...clientLatency,
        modelId: row.modelId ?? undefined,
        ragEnabled: row.workspaceId !== null,
      }))
    }
  } catch (error) {
    console.warn('[CHAT_CLIENT_LATENCY_CAPTURE_FAILED]', error instanceof Error ? error.name : 'UnknownError')
  }

  return new NextResponse(null, { status: 204 })
}
