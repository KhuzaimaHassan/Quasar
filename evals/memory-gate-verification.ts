import type { Case, Memory } from './memory-relevance';

// New synthetic accounts and wording for the refined gate comparison.
export const verificationMemories: Memory[] = [
  { id: 'verbosity', user: 'user-a', workspace: null, key: 'response_length', value: 'Brief', updated: 20, confidence: 1 },
  { id: 'language', user: 'user-a', workspace: null, key: 'preferred_language', value: 'Python', updated: 19, confidence: 1 },
  { id: 'units', user: 'user-a', workspace: null, key: 'measurement_units', value: 'Metric', updated: 18, confidence: 1 },
  { id: 'editor', user: 'user-a', workspace: null, key: 'editor', value: 'Helix', updated: 17, confidence: 1 },
  { id: 'comet-db', user: 'user-a', workspace: 'comet', key: 'database_engine', value: 'PostgreSQL', updated: 16, confidence: 1 },
  { id: 'delta-db', user: 'user-a', workspace: 'delta', key: 'database_engine', value: 'SQLite', updated: 15, confidence: 1 },
  { id: 'framework', user: 'user-a', workspace: 'comet', key: 'test_framework', value: 'Pytest', updated: 14, confidence: 1 },
  { id: 'region', user: 'user-a', workspace: 'delta', key: 'deployment_region', value: 'Tokyo', updated: 13, confidence: 1 },
];

export const verificationCases: Case[] = [
  { name: 'my language', query: 'Which language do I prefer?', workspace: null, relevant: ['language'] },
  { name: 'my editor', query: 'Remind me which editor is mine', workspace: null, relevant: ['editor'] },
  { name: 'workspace database', query: 'Which database does this project use?', workspace: 'comet', relevant: ['comet-db'] },
  { name: 'workspace database delta', query: 'What database is this workspace using?', workspace: 'delta', relevant: ['delta-db'] },
  { name: 'framework request', query: 'Name the test framework', workspace: 'comet', relevant: ['framework'] },
  { name: 'region request', query: 'Where is the deployment region?', workspace: 'delta', relevant: ['region'] },
  { name: 'language and units', query: 'Use my preferred language and measurement units', workspace: null, relevant: ['language', 'units'] },
  { name: 'units request', query: 'Should measurements use metric units?', workspace: null, relevant: ['units'] },
  { name: 'length request', query: 'Please keep responses brief', workspace: null, relevant: ['verbosity'] },
  { name: 'language alias', query: 'Is Python my preferred language?', workspace: null, relevant: ['language'] },
  { name: 'general database', query: 'What is a database engine?', workspace: 'comet', relevant: [] },
  { name: 'general how to', query: 'How do I use a database engine in a tutorial?', workspace: 'comet', relevant: [] },
  { name: 'homework language', query: 'Explain the language of my history textbook', workspace: null, relevant: [] },
  { name: 'technical lesson', query: 'Explain Python closures', workspace: null, relevant: [] },
  { name: 'general framework', query: 'What is a test framework?', workspace: 'comet', relevant: [] },
  { name: 'general units', query: 'Explain metric units in physics', workspace: null, relevant: [] },
  { name: 'unrelated prose', query: 'Write a brief answer to this geography question', workspace: null, relevant: [] },
  { name: 'other workspace', query: 'What is the deployment region?', workspace: 'comet', relevant: [] },
  { name: 'no workspace', query: 'Which database does this workspace use?', workspace: null, relevant: [] },
  { name: 'general editor', query: 'What is an editor in publishing?', workspace: null, relevant: [] },
];
