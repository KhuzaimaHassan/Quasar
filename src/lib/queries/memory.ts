import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { Memory } from "@prisma/client"
import { CreateMemoryInput, UpdateMemoryInput } from "../validations/memory"

export function useMemories() {
  return useQuery({
    queryKey: ['memories'],
    queryFn: async () => {
      const res = await fetch('/api/memory')
      if (!res.ok) {
        throw new Error('Failed to fetch memories')
      }
      return res.json() as Promise<(Memory & { workspace: { id: string; name: string } | null })[]>
    }
  })
}

export type MemoryExtractionJob = {
  messageId: string
  conversationId: string
  createdAt: string
  turnNumber: number
  status: 'processing' | 'completed' | 'failed'
  attempts: number
  recoveryAttempts: number
  manualRetries: number
  errorType?: string
}

export function useMemoryExtractionJobs() {
  return useQuery({
    queryKey: ['memory-extraction-jobs'],
    queryFn: async () => {
      const res = await fetch('/api/memory/jobs')
      if (!res.ok) throw new Error('Failed to fetch extraction status')
      return res.json() as Promise<MemoryExtractionJob[]>
    },
    refetchInterval: query => query.state.data?.some(job => job.status === 'processing') ? 5000 : false,
  })
}

export function useRetryMemoryExtractionJob() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (messageId: string) => {
      const res = await fetch(`/api/memory/jobs/${encodeURIComponent(messageId)}/retry`, { method: 'POST' })
      if (!res.ok) throw new Error(res.status === 409 ? 'This extraction is no longer eligible for retry.' : 'Could not retry extraction.')
      return res.json() as Promise<{ accepted: true }>
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['memory-extraction-jobs'] }),
  })
}

export function useCreateMemory() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (data: CreateMemoryInput) => {
      const res = await fetch('/api/memory', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
      if (!res.ok) {
        throw new Error('Failed to create memory')
      }
      return res.json() as Promise<Memory>
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['memories'] })
    }
  })
}

export function useUpdateMemory() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, data }: { id: string; data: UpdateMemoryInput }) => {
      const res = await fetch(`/api/memory/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })
      if (!res.ok) {
        throw new Error('Failed to update memory')
      }
      return res.json() as Promise<Memory>
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['memories'] })
    }
  })
}

export function useDeleteMemory() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      const res = await fetch(`/api/memory/${id}`, {
        method: 'DELETE',
      })
      if (!res.ok) {
        throw new Error('Failed to delete memory')
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['memories'] })
    }
  })
}

export function useClearMemories() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/memory', {
        method: 'DELETE',
      })
      if (!res.ok) {
        throw new Error('Failed to clear memories')
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['memories'] })
    }
  })
}
