/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { showDiffModal } from '../src/renderer/renderer-diff.js';

describe('Vibe Transfer in Diff Modal', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <div id="diff-modal" class="modal">
        <div id="diff-container"></div>
      </div>
    `;
    window.veloceAPI = {
      convertFileSrc: vi.fn(p => `asset://${p}`)
    };
    window.requestAnimationFrame = cb => cb();
  });

  const findVibeTransferColumns = () => {
    const container = document.getElementById('diff-container');
    const sections = Array.from(container.querySelectorAll('.diff-section'));
    return sections.filter(sec => {
      const titleSpan = sec.querySelector('h3 > span > span');
      return titleSpan && titleSpan.textContent === 'Vibe Transfer';
    });
  };

  it('shows diff highlight and preserves multiline text when Vibe Transfer settings differ', () => {
    showDiffModal(
      { name: 'a.png', path: 'C:\\a.png' },
      { name: 'b.png', path: 'C:\\b.png' },
      {
        prompt: '1girl',
        params: {
          reference_strength_multiple: [0.6, 0.3],
          reference_information_extracted_multiple: [1, 0.5]
        }
      },
      {
        prompt: '1girl',
        params: {
          reference_strength_multiple: [0.6],
          reference_information_extracted_multiple: []
        }
      }
    );

    const vibeSections = findVibeTransferColumns();
    expect(vibeSections).toHaveLength(2);
    expect(vibeSections[0].querySelector('h3').classList.contains('has-diff')).toBe(true);
    expect(vibeSections[1].querySelector('h3').classList.contains('has-diff')).toBe(true);
    expect(vibeSections[0].querySelector('.prompt-look.text-box')).not.toBeNull();
    expect(vibeSections[0].querySelector('.diff-param-text.removed').textContent).toBe(
      '強さ 0.6 / 情報抽出量 1\n強さ 0.3 / 情報抽出量 0.5'
    );
    expect(vibeSections[1].querySelector('.diff-param-text.added').textContent).toBe(
      '強さ 0.6'
    );
    expect(vibeSections[0].querySelector('.diff-copy-btn')).toBeNull();
    expect(vibeSections[1].querySelector('.diff-copy-btn')).toBeNull();
  });

  it('shows なし on the side without Vibe Transfer when only one image uses it', () => {
    showDiffModal(
      { name: 'vibe.png', path: 'C:\\vibe.png' },
      { name: 'normal.png', path: 'C:\\normal.png' },
      {
        prompt: '1girl',
        params: {
          reference_strength_multiple: [0.6],
          reference_information_extracted_multiple: []
        }
      },
      {
        prompt: '1girl',
        params: {}
      }
    );

    const vibeSections = findVibeTransferColumns();
    expect(vibeSections).toHaveLength(2);
    expect(vibeSections[0].querySelector('.diff-param-text.removed').textContent).toBe('強さ 0.6');
    expect(vibeSections[1].querySelector('.diff-tag-empty').textContent).toBe('なし');
  });

  it('omits Vibe Transfer section when neither image uses Vibe Transfer', () => {
    showDiffModal(
      { name: 'n1.png', path: 'C:\\n1.png' },
      { name: 'n2.png', path: 'C:\\n2.png' },
      { prompt: '1girl', params: {} },
      { prompt: '1boy', params: {} }
    );

    expect(findVibeTransferColumns()).toHaveLength(0);
  });
});
