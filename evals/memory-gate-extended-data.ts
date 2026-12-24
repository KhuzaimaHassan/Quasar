import type { Case, Memory } from './memory-relevance';

// Synthetic profiles and labels. These are development examples, not user logs.
export const extendedMemories: Memory[] = [
  { id: 'steps', user: 'user-a', workspace: null, key: 'response_format', value: 'Numbered steps', updated: 30, confidence: 1 },
  { id: 'units', user: 'user-a', workspace: null, key: 'measurement_units', value: 'Celsius', updated: 29, confidence: 1 },
  { id: 'editor', user: 'user-a', workspace: null, key: 'preferred_editor', value: 'Sublime Text', updated: 28, confidence: 1 },
  { id: 'language', user: 'user-a', workspace: null, key: 'coding_language', value: 'Rust', updated: 27, confidence: 1 },
  { id: 'atlas-db', user: 'user-a', workspace: 'atlas', key: 'database_engine', value: 'MariaDB', updated: 26, confidence: 1 },
  { id: 'orbit-db', user: 'user-a', workspace: 'orbit', key: 'database_engine', value: 'CockroachDB', updated: 25, confidence: 1 },
  { id: 'atlas-region', user: 'user-a', workspace: 'atlas', key: 'deployment_region', value: 'Frankfurt', updated: 24, confidence: 1 },
  { id: 'foreign', user: 'user-b', workspace: 'atlas', key: 'database_engine', value: 'Oracle', updated: 31, confidence: 1 },
];

export const extendedCases: Case[] = [
  { name: 'saved format', query: 'What response format did I save?', workspace: null, relevant: ['steps'] },
  { name: 'apply format', query: 'Please keep your replies in numbered steps', workspace: null, relevant: ['steps'] },
  { name: 'editor recall', query: 'Which editor do I prefer?', workspace: null, relevant: ['editor'] },
  { name: 'language recall', query: 'Remind me of my coding language', workspace: null, relevant: ['language'] },
  { name: 'units recall', query: 'What measurement units do I use?', workspace: null, relevant: ['units'] },
  { name: 'apply two', query: 'Use my preferred editor and coding language', workspace: null, relevant: ['editor', 'language'] },
  { name: 'atlas database', query: 'Which database does this project use?', workspace: 'atlas', relevant: ['atlas-db'] },
  { name: 'orbit database', query: 'Which database does this project use?', workspace: 'orbit', relevant: ['orbit-db'] },
  { name: 'region recall', query: 'Where is the deployment region?', workspace: 'atlas', relevant: ['atlas-region'] },
  { name: 'named setting', query: 'Show the database engine for this workspace', workspace: 'atlas', relevant: ['atlas-db'] },
  { name: 'global in workspace', query: 'Which editor do I prefer?', workspace: 'orbit', relevant: ['editor'] },
  { name: 'no project', query: 'Which database does this project use?', workspace: null, relevant: [] },
  { name: 'no region in orbit', query: 'Where is the deployment region?', workspace: 'orbit', relevant: [] },
  { name: 'general editor', query: 'What is a text editor used for?', workspace: null, relevant: [] },
  { name: 'general database', query: 'Explain how a database engine works', workspace: 'atlas', relevant: [] },
  { name: 'general region', query: 'Describe the geography of the Frankfurt region', workspace: 'atlas', relevant: [] },
  { name: 'general units', query: 'Convert Celsius to Fahrenheit', workspace: null, relevant: [] },
  { name: 'general language', query: 'Explain ownership in Rust', workspace: null, relevant: [] },
  { name: 'personal homework', query: 'Explain the language in my history textbook', workspace: null, relevant: [] },
  { name: 'personal article', query: 'Summarize my article about database engines', workspace: 'atlas', relevant: [] },
  { name: 'writing task', query: 'Write my response to a job application', workspace: null, relevant: [] },
  { name: 'general instructions', query: 'Give numbered steps to assemble a chair', workspace: null, relevant: [] },
  { name: 'technical teaching', query: 'How do I use a database engine in a tutorial?', workspace: 'atlas', relevant: [] },
  { name: 'format lesson', query: 'What is a response format in HTTP?', workspace: null, relevant: [] },
  { name: 'indirect editor', query: 'What did I choose as my editor?', workspace: null, relevant: ['editor'] },
  { name: 'indirect region', query: 'Where did we deploy this project?', workspace: 'atlas', relevant: ['atlas-region'] },
  { name: 'apply language', query: 'Please use my coding language', workspace: null, relevant: ['language'] },
  { name: 'general coding', query: 'How can I write a Rust program?', workspace: null, relevant: [] },
  { name: 'saved value query', query: 'What value did I save for database engine?', workspace: 'atlas', relevant: ['atlas-db'] },
  { name: 'unrelated comparison', query: 'Compare Rust and MariaDB for a classroom example', workspace: 'atlas', relevant: [] },
  { name: 'units instruction', query: 'Use my measurement units for the temperature', workspace: null, relevant: ['units'] },
  { name: 'project summary', query: 'Summarize this project database documentation', workspace: 'atlas', relevant: [] },
];

// Reserved validation examples. Keep these unchanged when tuning the gate.
export const validationMemories: Memory[] = [
  { id: 'tone', user: 'user-a', workspace: null, key: 'writing_tone', value: 'Friendly', updated: 20, confidence: 1 },
  { id: 'timezone', user: 'user-a', workspace: null, key: 'local_timezone', value: 'Lisbon', updated: 19, confidence: 1 },
  { id: 'framework', user: 'user-a', workspace: 'cedar', key: 'test_framework', value: 'Jest', updated: 18, confidence: 1 },
  { id: 'other-framework', user: 'user-a', workspace: 'maple', key: 'test_framework', value: 'Vitest', updated: 17, confidence: 1 },
];

export const validationCases: Case[] = [
  { name: 'tone recall', query: 'What writing tone do I prefer?', workspace: null, relevant: ['tone'] },
  { name: 'timezone recall', query: 'Remind me of my local timezone', workspace: null, relevant: ['timezone'] },
  { name: 'framework recall', query: 'Which test framework does this workspace use?', workspace: 'cedar', relevant: ['framework'] },
  { name: 'other project', query: 'Which test framework does this project use?', workspace: 'maple', relevant: ['other-framework'] },
  { name: 'apply tone', query: 'Use my writing tone for this email', workspace: null, relevant: ['tone'] },
  { name: 'general timezone', query: 'Convert Lisbon time to UTC', workspace: null, relevant: [] },
  { name: 'general tone', query: 'Describe the writing tone of this poem', workspace: null, relevant: [] },
  { name: 'general testing', query: 'Explain how Jest runs tests', workspace: 'cedar', relevant: [] },
  { name: 'my poem', query: 'Give feedback on the tone of my poem', workspace: null, relevant: [] },
  { name: 'no framework', query: 'Which test framework does this workspace use?', workspace: null, relevant: [] },
  { name: 'indirect timezone', query: 'What time zone should my calendar use?', workspace: null, relevant: ['timezone'] },
  { name: 'indirect framework', query: 'What did we choose for tests in this project?', workspace: 'cedar', relevant: ['framework'] },
];
