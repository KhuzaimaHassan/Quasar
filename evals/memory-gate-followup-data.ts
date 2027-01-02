import type { Case, Memory } from './memory-relevance'

// Fresh, synthetic follow-up cases authored after the earlier reserved set
// exposed a miss on an indirect measurement-preference question.
export const followupMemories: Memory[] = [
  { id: 'units', user: 'user-a', workspace: null, key: 'measurement_units', value: 'Metric', updated: 10, confidence: 1 },
  { id: 'length', user: 'user-a', workspace: null, key: 'response_length', value: 'Brief', updated: 9, confidence: 1 },
  { id: 'format', user: 'user-a', workspace: null, key: 'response_format', value: 'Numbered steps', updated: 8, confidence: 1 },
  { id: 'timezone', user: 'user-a', workspace: null, key: 'calendar_timezone', value: 'Europe/Lisbon', updated: 7, confidence: 1 },
  { id: 'framework', user: 'user-a', workspace: 'pine', key: 'test_framework', value: 'Vitest', updated: 6, confidence: 1 },
]

export const followupCases: Case[] = [
  { name: 'indirect units existing', query: 'What units should my measurements use?', workspace: null, relevant: ['units'] },
  { name: 'unit system paraphrase', query: 'What unit system should my measurements use?', workspace: null, relevant: ['units'] },
  { name: 'measurement units paraphrase', query: 'Which measurement units should my reports use?', workspace: null, relevant: ['units'] },
  { name: 'length setting paraphrase', query: 'What response length should my summaries use?', workspace: null, relevant: ['length'] },
  { name: 'format setting paraphrase', query: 'Which format should my reports follow?', workspace: null, relevant: ['format'] },
  { name: 'first-person format recall', query: 'How should I format my answers?', workspace: null, relevant: ['format'] },
  { name: 'timezone setting paraphrase', query: 'What timezone should my calendar use?', workspace: null, relevant: ['timezone'] },
  { name: 'split timezone paraphrase', query: 'What time zone should my calendar use?', workspace: null, relevant: ['timezone'] },
  { name: 'saved measurement recall', query: 'Which measurement system did I choose?', workspace: null, relevant: ['units'] },
  { name: 'saved length recall', query: 'What response length did I request?', workspace: null, relevant: ['length'] },
  { name: 'plural workspace setting', query: 'What did we choose for tests in this project?', workspace: 'pine', relevant: ['framework'] },
  { name: 'general units lesson', query: 'Explain how measurement units work', workspace: null, relevant: [] },
  { name: 'generic recipe units', query: 'What units should a recipe use?', workspace: null, relevant: [] },
  { name: 'generic framework advice', query: 'What framework should my project use?', workspace: 'pine', relevant: [] },
  { name: 'survey length', query: 'What response length is my survey?', workspace: null, relevant: [] },
  { name: 'unit conversion', query: 'Convert metric units to imperial units', workspace: null, relevant: [] },
  { name: 'sample calendar', query: 'What timezone should the sample calendar use?', workspace: null, relevant: [] },
  { name: 'generic tests explanation', query: 'Explain how tests work in a project', workspace: 'pine', relevant: [] },
  { name: 'workspace isolation', query: 'Which test framework does this project use?', workspace: null, relevant: [] },
]
