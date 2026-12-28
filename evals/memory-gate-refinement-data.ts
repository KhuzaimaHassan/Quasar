import type { Case, Memory } from './memory-relevance'

// Synthetic examples with query-specific labels. General questions do not
// require a saved value merely because they mention the same subject.
export const refinementMemories: Memory[] = [
  { id: 'format', user: 'user-a', workspace: null, key: 'response_format', value: 'Numbered steps', updated: 40, confidence: 1 },
  { id: 'tone', user: 'user-a', workspace: null, key: 'writing_tone', value: 'Friendly', updated: 39, confidence: 1 },
  { id: 'editor', user: 'user-a', workspace: null, key: 'preferred_editor', value: 'Helix', updated: 38, confidence: 1 },
  { id: 'language', user: 'user-a', workspace: null, key: 'coding_language', value: 'Rust', updated: 37, confidence: 1 },
  { id: 'db', user: 'user-a', workspace: 'cedar', key: 'database_engine', value: 'PostgreSQL', updated: 36, confidence: 1 },
  { id: 'region', user: 'user-a', workspace: 'cedar', key: 'deployment_region', value: 'Lisbon', updated: 35, confidence: 1 },
  { id: 'other-db', user: 'user-a', workspace: 'maple', key: 'database_engine', value: 'SQLite', updated: 34, confidence: 1 },
  { id: 'foreign', user: 'user-b', workspace: 'cedar', key: 'database_engine', value: 'MariaDB', updated: 41, confidence: 1 },
]

export const refinementCases: Case[] = [
  { name: 'saved editor', query: 'Which editor do I prefer?', workspace: null, relevant: ['editor'] },
  { name: 'saved tone', query: 'What writing tone did I request?', workspace: null, relevant: ['tone'] },
  { name: 'apply format', query: 'Please keep your responses in numbered steps', workspace: null, relevant: ['format'] },
  { name: 'apply two', query: 'Use my preferred editor and coding language', workspace: null, relevant: ['editor', 'language'] },
  { name: 'workspace db', query: 'Which database engine does this project use?', workspace: 'cedar', relevant: ['db'] },
  { name: 'other workspace db', query: 'Which database engine does this project use?', workspace: 'maple', relevant: ['other-db'] },
  { name: 'no workspace db', query: 'Which database engine does this project use?', workspace: null, relevant: [] },
  { name: 'region recall', query: 'Where is the deployment region?', workspace: 'cedar', relevant: ['region'] },
  { name: 'general subject', query: 'Explain PostgreSQL indexes in simple terms', workspace: 'cedar', relevant: [] },
  { name: 'my article', query: 'Summarize my article on database engines', workspace: 'cedar', relevant: [] },
  { name: 'my poem', query: 'What is the writing tone of my poem?', workspace: null, relevant: [] },
  { name: 'my application', query: 'What is my database connection string?', workspace: 'cedar', relevant: [] },
  { name: 'my course', query: 'Which editor is best for my beginner course?', workspace: null, relevant: [] },
  { name: 'project lesson', query: 'Explain how this project uses a database engine', workspace: 'cedar', relevant: [] },
  { name: 'project summary', query: 'Summarize the database engine section of this project report', workspace: 'cedar', relevant: [] },
  { name: 'value comparison', query: 'Compare Rust and PostgreSQL for a classroom exercise', workspace: 'cedar', relevant: [] },
  { name: 'unrelated place', query: 'What is the population of Lisbon?', workspace: 'cedar', relevant: [] },
  { name: 'style task', query: 'Write a friendly response to my landlord', workspace: null, relevant: [] },
  { name: 'general setting', query: 'Show me how to change the writing tone of this essay', workspace: null, relevant: [] },
  { name: 'named setting', query: 'Show the database engine for this workspace', workspace: 'cedar', relevant: ['db'] },
  { name: 'mixed topic', query: 'Use my writing tone to explain database engines', workspace: 'cedar', relevant: ['tone'] },
  { name: 'question with topic', query: 'What is my preferred editor for writing Rust tutorials?', workspace: null, relevant: ['editor'] },
  { name: 'general language', query: 'What is Rust ownership?', workspace: null, relevant: [] },
  { name: 'other workspace region', query: 'Where is the deployment region?', workspace: 'maple', relevant: [] },
]

export const reservedMemories: Memory[] = [
  { id: 'units', user: 'user-a', workspace: null, key: 'measurement_units', value: 'Metric', updated: 10, confidence: 1 },
  { id: 'length', user: 'user-a', workspace: null, key: 'response_length', value: 'Brief', updated: 9, confidence: 1 },
  { id: 'framework', user: 'user-a', workspace: 'pine', key: 'test_framework', value: 'Vitest', updated: 8, confidence: 1 },
]

export const reservedCases: Case[] = [
  { name: 'units recall', query: 'What measurement units do I use?', workspace: null, relevant: ['units'] },
  { name: 'length recall', query: 'What response length did I request?', workspace: null, relevant: ['length'] },
  { name: 'framework recall', query: 'Which test framework does this project use?', workspace: 'pine', relevant: ['framework'] },
  { name: 'general units', query: 'Convert metric units to imperial units', workspace: null, relevant: [] },
  { name: 'general framework', query: 'Explain how Vitest runs tests', workspace: 'pine', relevant: [] },
  { name: 'personal essay', query: 'What is the response length of my survey?', workspace: null, relevant: [] },
  { name: 'personal report', query: 'Summarize my test framework report', workspace: 'pine', relevant: [] },
  { name: 'indirect units', query: 'What units should my measurements use?', workspace: null, relevant: ['units'] },
  { name: 'instruction length', query: 'Keep your responses brief', workspace: null, relevant: ['length'] },
  { name: 'no workspace', query: 'Which test framework does this project use?', workspace: null, relevant: [] },
]

// Reproduces the broad key overlaps seen in workspace-query shadow counts
// without using account data. The actual selected production values are unknown.
export const workspaceFocusMemories: Memory[] = [
  { id: 'cedar-db', user: 'user-a', workspace: 'cedar', key: 'database_engine', value: 'PostgreSQL', updated: 20, confidence: 1 },
  { id: 'maple-db', user: 'user-a', workspace: 'maple', key: 'database_engine', value: 'SQLite', updated: 19, confidence: 1 },
  { id: 'label', user: 'user-a', workspace: null, key: 'database_label', value: 'Sample label', updated: 18, confidence: 1 },
  { id: 'project', user: 'user-a', workspace: null, key: 'project_identifier', value: 'Sample identifier', updated: 17, confidence: 1 },
  { id: 'region', user: 'user-a', workspace: 'cedar', key: 'project_region', value: 'Lisbon', updated: 16, confidence: 1 },
  { id: 'editor', user: 'user-a', workspace: null, key: 'preferred_editor', value: 'Helix', updated: 15, confidence: 1 },
  { id: 'foreign', user: 'user-b', workspace: 'cedar', key: 'database_engine', value: 'MariaDB', updated: 21, confidence: 1 },
]

export const workspaceFocusCases: Case[] = [
  { name: 'two workspace facts', query: 'Which database engine and deployment region does this workspace use?', workspace: 'cedar', relevant: ['cedar-db', 'region'] },
  { name: 'indirect deployment', query: 'Where is this project deployed?', workspace: 'cedar', relevant: ['region'] },
  { name: 'indirect other workspace', query: 'Where is this project deployed?', workspace: 'maple', relevant: [] },
  { name: 'cedar database', query: 'Which database engine does this project use?', workspace: 'cedar', relevant: ['cedar-db'] },
  { name: 'maple database', query: 'Which database engine does this project use?', workspace: 'maple', relevant: ['maple-db'] },
  { name: 'named database', query: 'Show the database engine for this workspace', workspace: 'cedar', relevant: ['cedar-db'] },
  { name: 'short database', query: 'What database does this workspace use?', workspace: 'cedar', relevant: ['cedar-db'] },
  { name: 'project region', query: 'Which region does this project use?', workspace: 'cedar', relevant: ['region'] },
  { name: 'personal editor', query: 'Which editor do I prefer?', workspace: 'cedar', relevant: ['editor'] },
  { name: 'no workspace', query: 'Which database engine does this project use?', workspace: null, relevant: [] },
  { name: 'other workspace region', query: 'Which region does this project use?', workspace: 'maple', relevant: [] },
  { name: 'general explanation', query: 'Explain PostgreSQL indexes in simple terms', workspace: 'cedar', relevant: [] },
  { name: 'mixed style', query: 'Use my preferred editor to explain database engines', workspace: 'cedar', relevant: ['editor'] },
]
