import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import SecurityPanel from '../src/components/SecurityPanel.jsx';
import ScorePanel from '../src/components/ScorePanel.jsx';
import CommitActivity from '../src/components/CommitActivity.jsx';
import ErrorScreen from '../src/components/ErrorScreen.jsx';

describe('RepoMedic UI components (React Testing Library)', () => {
  it('SecurityPanel renders explicit Not scanned yet state without fake CVEs', () => {
    render(<SecurityPanel vulnerabilities={[]} scanStatus="not_scanned" />);
    expect(screen.getByText('Dependency Vulnerabilities — Not scanned yet')).toBeInTheDocument();
    expect(screen.getByText('Not scanned yet')).toBeInTheDocument();
    expect(screen.queryByText(/CVE-/i)).not.toBeInTheDocument();
  });

  it('ScorePanel handles insufficient/null data without NaN and toggles breakdown cleanly', () => {
    render(
      <ScorePanel
        data={{
          healthScore: null,
          riskScore: null,
          riskLevel: null,
          scoringVersion: 'v1.0',
          onboardingComplexity: null,
          scoreStatus: { health: 'insufficient_data', risk: 'insufficient_data' },
          scoreDetails: {
            health: {
              score: null,
              status: 'insufficient_data',
              earnedPoints: 20,
              availableWeight: 35,
              maxWeight: 100,
              reason: 'Insufficient available signals (35/100 weight; minimum 50 required).',
              factors: [
                {
                  key: 'documentation',
                  label: 'Documentation & Clarity',
                  status: 'measured',
                  earned: 20,
                  max: 25,
                  reason: 'README present and clear description.',
                },
              ],
            },
            risk: {
              score: null,
              status: 'insufficient_data',
              earnedPoints: 0,
              availableWeight: 0,
              maxWeight: 100,
              factors: [],
            },
          },
          codeMetrics: {
            totalFiles: null,
            estimatedLines: null,
            status: { totalFiles: 'unavailable' },
          },
        }}
      />
    );

    expect(screen.getByText(/Scoring v1\.0/)).toBeInTheDocument();
    expect(screen.getAllByText(/Insufficient data/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Not measured yet').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('NaN');

    const toggleButton = screen.getByRole('button', { name: /How this is calculated/i });
    expect(toggleButton).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggleButton);
    expect(toggleButton).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Documentation & Clarity')).toBeInTheDocument();
  });

  it('CommitActivity renders HTTP 202 computing state and triggers manual retry callback once', () => {
    const onRetry = vi.fn();
    render(
      <CommitActivity
        commitActivity={[]}
        commitActivityStatus="unavailable"
        commitActivityDetail="computing_202"
        onRetry={onRetry}
      />
    );

    expect(screen.getByText('Commit stats are still computing')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry Commit Stats/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('ErrorScreen displays not_found details and invokes onReset', () => {
    const onReset = vi.fn();
    render(
      <ErrorScreen
        error={{ type: 'not_found', message: 'Repository not found.' }}
        lastUrl="https://github.com/acme/missing"
        onReset={onReset}
      />
    );

    expect(screen.getByText('Repository Not Found')).toBeInTheDocument();
    expect(screen.getByText('https://github.com/acme/missing')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Try Another Repo/i }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});
