/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { showDiffModal } from '../src/renderer/renderer-diff.js';

describe('Img2Img in Diff Modal', () => {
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

  const findImg2ImgColumns = () => {
    const container = document.getElementById('diff-container');
    const sections = Array.from(container.querySelectorAll('.diff-section'));
    return sections.filter(sec => {
      const titleSpan = sec.querySelector('h3 > span > span');
      return titleSpan && titleSpan.textContent === 'Img2Img';
    });
  };

  it('shows diff highlight when two images have different Img2Img parameters', () => {
    showDiffModal(
      { name: 'a.png', path: 'C:\\a.png' },
      { name: 'b.png', path: 'C:\\b.png' },
      {
        prompt: '1girl',
        params: {
          request_type: 'Img2ImgRequest',
          strength: 0.7,
          noise: 0.05,
          extra_noise_seed: 1993016503
        }
      },
      {
        prompt: '1girl',
        params: {
          request_type: 'ImageToImageRequest',
          strength: 0.5,
          noise: 0
        }
      }
    );

    const img2imgSections = findImg2ImgColumns();
    expect(img2imgSections).toHaveLength(2);
    expect(img2imgSections[0].querySelector('h3').classList.contains('has-diff')).toBe(true);
    expect(img2imgSections[1].querySelector('h3').classList.contains('has-diff')).toBe(true);
    expect(img2imgSections[0].querySelector('.diff-param-text.removed').textContent).toBe(
      '強度 0.7 / ノイズ 0.05 / 追加ノイズシード 1993016503'
    );
    expect(img2imgSections[1].querySelector('.diff-param-text.added').textContent).toBe(
      '強度 0.5 / ノイズ 0'
    );
    expect(img2imgSections[0].querySelector('.diff-copy-btn')).toBeNull();
    expect(img2imgSections[1].querySelector('.diff-copy-btn')).toBeNull();
  });

  it('shows なし on the side without Img2Img when only one image uses it', () => {
    showDiffModal(
      { name: 'i2i.png', path: 'C:\\i2i.png' },
      { name: 'normal.png', path: 'C:\\normal.png' },
      {
        prompt: '1girl',
        params: {
          request_type: 'Img2ImgRequest',
          strength: 0.7,
          noise: 0.05,
          extra_noise_seed: 1993016503
        }
      },
      {
        prompt: '1girl',
        params: {
          request_type: 'PromptGenerateRequest',
          strength: 0.7
        }
      }
    );

    const img2imgSections = findImg2ImgColumns();
    expect(img2imgSections).toHaveLength(2);
    expect(img2imgSections[0].querySelector('.diff-param-text.removed').textContent).toBe(
      '強度 0.7 / ノイズ 0.05 / 追加ノイズシード 1993016503'
    );
    expect(img2imgSections[1].querySelector('.diff-tag-empty').textContent).toBe('なし');
  });

  it('omits Img2Img section when neither image is Img2Img', () => {
    showDiffModal(
      { name: 'n1.png', path: 'C:\\n1.png' },
      { name: 'n2.png', path: 'C:\\n2.png' },
      { prompt: '1girl', params: { request_type: 'PromptGenerateRequest' } },
      { prompt: '1boy', params: {} }
    );

    expect(findImg2ImgColumns()).toHaveLength(0);
  });
});
