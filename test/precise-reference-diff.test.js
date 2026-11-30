/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { showDiffModal } from '../src/renderer/renderer-diff.js';

describe('Precise Reference in Diff Modal (v1.20.0 Item 5 Step 2)', () => {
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

  const findPreciseRefColumns = () => {
    const container = document.getElementById('diff-container');
    const sections = Array.from(container.querySelectorAll('.diff-section'));
    return sections.filter(sec => {
      const titleSpan = sec.querySelector('h3 > span > span');
      return titleSpan && titleSpan.textContent === 'Precise Reference';
    });
  };

  it('shows diff highlight when two images have different Precise Reference settings', () => {
    showDiffModal(
      { name: 'a.png', path: 'C:\\a.png' },
      { name: 'b.png', path: 'C:\\b.png' },
      {
        prompt: '1girl',
        params: {
          director_reference_descriptions: [
            { caption: { base_caption: 'character', char_captions: [] } },
            { caption: { base_caption: 'costume', char_captions: [] } }
          ],
          director_reference_strengths: [1, 0.7],
          director_reference_secondary_strengths: [0, 0],
          director_reference_information_extracted: [1, 1]
        }
      },
      {
        prompt: '1girl',
        params: {
          director_reference_descriptions: [
            { caption: { base_caption: 'style', char_captions: [] } }
          ],
          director_reference_strengths: [0.8],
          director_reference_secondary_strengths: [0.2],
          director_reference_information_extracted: [0.9]
        }
      }
    );

    const prSections = findPreciseRefColumns();
    expect(prSections).toHaveLength(2);
    expect(prSections[0].querySelector('h3').classList.contains('has-diff')).toBe(true);
    expect(prSections[1].querySelector('h3').classList.contains('has-diff')).toBe(true);

    // 複数行のため改行を保持する text-box クラスが使われること
    expect(prSections[0].querySelector('.prompt-look.text-box')).not.toBeNull();
    expect(prSections[0].querySelector('.diff-param-text.removed').textContent).toBe(
      'キャラクター（character）: 強さ 1 / 第2強さ 0 / 情報抽出量 1\n' +
      'コスチューム（costume）: 強さ 0.7 / 第2強さ 0 / 情報抽出量 1'
    );
    expect(prSections[1].querySelector('.diff-param-text.added').textContent).toBe(
      'スタイル（style）: 強さ 0.8 / 第2強さ 0.2 / 情報抽出量 0.9'
    );
    // 要約表示のためコピーボタンは付かないこと
    expect(prSections[0].querySelector('.diff-copy-btn')).toBeNull();
    expect(prSections[1].querySelector('.diff-copy-btn')).toBeNull();
  });

  it('shows なし on the side without Precise Reference when only one image uses it', () => {
    showDiffModal(
      { name: 'with_pr.png', path: 'C:\\with_pr.png' },
      { name: 'normal.png', path: 'C:\\normal.png' },
      {
        prompt: '1girl',
        params: {
          director_reference_descriptions: [
            { caption: { base_caption: 'character', char_captions: [] } }
          ],
          director_reference_strengths: [1],
          director_reference_secondary_strengths: [0],
          director_reference_information_extracted: [1]
        }
      },
      {
        prompt: '1girl',
        params: {
          director_reference_descriptions: null,
          director_reference_strengths: null,
          director_reference_secondary_strengths: null,
          director_reference_information_extracted: null
        }
      }
    );

    const prSections = findPreciseRefColumns();
    expect(prSections).toHaveLength(2);
    expect(prSections[0].querySelector('.diff-param-text.removed').textContent).toBe(
      'キャラクター（character）: 強さ 1 / 第2強さ 0 / 情報抽出量 1'
    );
    expect(prSections[1].querySelector('.diff-tag-empty').textContent).toBe('なし');
  });

  it('omits Precise Reference section when neither image uses Precise Reference', () => {
    showDiffModal(
      { name: 'n1.png', path: 'C:\\n1.png' },
      { name: 'n2.png', path: 'C:\\n2.png' },
      { prompt: '1girl', params: {} },
      { prompt: '1boy', params: {} }
    );

    expect(findPreciseRefColumns()).toHaveLength(0);
  });
});

