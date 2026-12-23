import type { Case, Memory } from './memory-relevance';

// Synthetic holdout authored after the alias map was fixed. No account data.
export const holdoutMemories: Memory[] = [
  { id: 'format', user: 'user-a', workspace: null, key: 'answer_format', value: 'Concise bullet points', updated: 40, confidence: 1 },
  { id: 'tone', user: 'user-a', workspace: null, key: 'writing_tone', value: 'Formal and direct', updated: 39, confidence: 1 },
  { id: 'language', user: 'user-a', workspace: null, key: 'default_language', value: 'TypeScript', updated: 38, confidence: 1 },
  { id: 'editor', user: 'user-a', workspace: null, key: 'editor', value: 'Neovim', updated: 37, confidence: 0.95 },
  { id: 'db-atlas', user: 'user-a', workspace: 'atlas', key: 'database_engine', value: 'PostgreSQL', updated: 36, confidence: 1 },
  { id: 'db-orbit', user: 'user-a', workspace: 'orbit', key: 'database_engine', value: 'SQLite', updated: 35, confidence: 1 },
  { id: 'runtime', user: 'user-a', workspace: 'atlas', key: 'browser_runtime', value: 'JavaScript', updated: 34, confidence: 0.9 },
  { id: 'deploy', user: 'user-a', workspace: 'orbit', key: 'deployment_region', value: 'Frankfurt', updated: 33, confidence: 1 },
  { id: 'tests', user: 'user-a', workspace: 'atlas', key: 'test_framework', value: 'Vitest', updated: 32, confidence: 0.9 },
  { id: 'units', user: 'user-a', workspace: null, key: 'measurement_units', value: 'Metric', updated: 31, confidence: 1 },
  { id: 'other', user: 'user-b', workspace: null, key: 'answer_format', value: 'Long essays', updated: 50, confidence: 1 },
];

export const holdoutCases: Case[] = [
  { name: 'format direct', query: 'What answer format did I request?', workspace: null, relevant: ['format'] },
  { name: 'format paraphrase', query: 'Please keep replies brief with bullets', workspace: null, relevant: ['format'] },
  { name: 'format indirect', query: 'How do I prefer my responses laid out?', workspace: null, relevant: ['format'] },
  { name: 'tone', query: 'What writing tone do I prefer?', workspace: null, relevant: ['tone'] },
  { name: 'language', query: 'What is my default language for code?', workspace: null, relevant: ['language'] },
  { name: 'editor', query: 'Which editor do I use?', workspace: null, relevant: ['editor'] },
  { name: 'database atlas', query: 'Which database engine powers this workspace?', workspace: 'atlas', relevant: ['db-atlas'] },
  { name: 'database orbit', query: 'Which database engine powers this workspace?', workspace: 'orbit', relevant: ['db-orbit'] },
  { name: 'database alias', query: 'Is this workspace using Postgres?', workspace: 'atlas', relevant: ['db-atlas'] },
  { name: 'runtime alias', query: 'Does the browser runtime use JS?', workspace: 'atlas', relevant: ['runtime'] },
  { name: 'test framework', query: 'Which test framework did we choose?', workspace: 'atlas', relevant: ['tests'] },
  { name: 'region', query: 'Where is the deployment region?', workspace: 'orbit', relevant: ['deploy'] },
  { name: 'units', query: 'Should measurements use metric units?', workspace: null, relevant: ['units'] },
  { name: 'multiple preferences', query: 'Apply my writing tone and answer format', workspace: null, relevant: ['tone', 'format'] },
  { name: 'unrelated geography', query: 'What is the capital of Peru?', workspace: 'atlas', relevant: [] },
  { name: 'unrelated writing', query: 'Write a concise answer to this history question', workspace: null, relevant: [] },
  { name: 'unrelated HTTP', query: 'Explain HTTP response status codes', workspace: null, relevant: [] },
  { name: 'unrelated bullets', query: 'How do bullet points work in a slide editor?', workspace: null, relevant: [] },
  { name: 'unrelated language', query: 'Explain the language of Shakespeare', workspace: null, relevant: [] },
  { name: 'unrelated database lesson', query: 'Explain how a database engine works in general', workspace: 'atlas', relevant: [] },
  { name: 'no workspace database', query: 'Which database engine does this workspace use?', workspace: null, relevant: [] },
  { name: 'other workspace region', query: 'What is the deployment region?', workspace: 'atlas', relevant: [] },
  { name: 'unrelated concise', query: 'Give a concise summary of the French Revolution', workspace: null, relevant: [] },
  { name: 'unrelated runtime', query: 'What does JS stand for?', workspace: null, relevant: [] },
];
