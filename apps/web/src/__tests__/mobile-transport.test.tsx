import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MobileTransportControls } from '../player/StageOverlays';

afterEach(cleanup);

describe('mobile episode controls', () => {
  const previous = { season: 1, number: 3 };
  const next = { season: 1, number: 5 };
  const position = { currentTime: 60, duration: 2880, paused: true };

  it('navigates to adjacent episodes while keeping seek and playback actions separate', () => {
    const navigate = vi.fn(), jump = vi.fn(), play = vi.fn();
    render(<MobileTransportControls position={position} ended={false} adjacent={{ previous, next }} onNavigateEpisode={navigate} onJumpPlayback={jump} onTogglePlay={play} />);
    fireEvent.click(screen.getByRole('button', { name: 'Previous episode' }));
    expect(navigate).toHaveBeenLastCalledWith(previous);
    fireEvent.click(screen.getByRole('button', { name: 'Next episode' }));
    expect(navigate).toHaveBeenLastCalledWith(next);
    fireEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' }));
    expect(jump).toHaveBeenLastCalledWith(-10);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    expect(play).toHaveBeenCalledOnce(); expect(navigate).toHaveBeenCalledTimes(2);
  });

  it('omits unavailable adjacent episodes and respects watch party host controls', () => {
    const props = { position, ended: false, onNavigateEpisode: vi.fn(), onJumpPlayback: vi.fn(), onTogglePlay: vi.fn() };
    const { rerender } = render(<MobileTransportControls {...props} adjacent={{ next }} />);
    expect(screen.queryByRole('button', { name: 'Previous episode' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Next episode' })).toBeTruthy();
    rerender(<MobileTransportControls {...props} adjacent={{ previous }} />);
    expect(screen.queryByRole('button', { name: 'Next episode' })).toBeNull();
    rerender(<MobileTransportControls {...props} adjacent={{ previous, next }} partyLocked />);
    expect(screen.queryByRole('region', { name: 'Touch playback controls' })).toBeNull();
  });
});
