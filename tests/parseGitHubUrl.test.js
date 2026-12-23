import { describe, expect, it } from 'vitest';
import { parseGitHubUrl } from '../src/services/githubApi.js';

describe('parseGitHubUrl', () => {
  it('parses owner/repo shorthand', () => {
    expect(parseGitHubUrl('facebook/react')).toEqual({ owner: 'facebook', repo: 'react' });
    expect(parseGitHubUrl('26Naitik/repomedic-ai')).toEqual({ owner: '26Naitik', repo: 'repomedic-ai' });
    expect(parseGitHubUrl('  vercel/next.js  ')).toEqual({ owner: 'vercel', repo: 'next.js' });
  });

  it('parses HTTPS and HTTP GitHub URLs with optional .git or trailing slash', () => {
    expect(parseGitHubUrl('https://github.com/facebook/react')).toEqual({ owner: 'facebook', repo: 'react' });
    expect(parseGitHubUrl('https://github.com/facebook/react/')).toEqual({ owner: 'facebook', repo: 'react' });
    expect(parseGitHubUrl('https://github.com/facebook/react.git')).toEqual({ owner: 'facebook', repo: 'react' });
    expect(parseGitHubUrl('http://github.com/tailwindlabs/tailwindcss/tree/main')).toEqual({
      owner: 'tailwindlabs',
      repo: 'tailwindcss',
    });
  });

  it('parses SSH GitHub URLs', () => {
    expect(parseGitHubUrl('git@github.com:facebook/react.git')).toEqual({ owner: 'facebook', repo: 'react' });
  });

  it('returns null for empty, invalid, or non-GitHub inputs', () => {
    expect(parseGitHubUrl('')).toBeNull();
    expect(parseGitHubUrl('   ')).toBeNull();
    expect(parseGitHubUrl('react')).toBeNull();
    expect(parseGitHubUrl('https://gitlab.com/owner/repo')).toBeNull();
    expect(parseGitHubUrl(null)).toBeNull();
    expect(parseGitHubUrl(undefined)).toBeNull();
  });
});
