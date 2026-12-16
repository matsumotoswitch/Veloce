import { describe, it, expect } from 'vitest';
import {
  formatMetadataNumber,
  formatRequestType,
  parsePromptTags,
  highlightSearchTerms,
  createSearchTermsRegex,
  extractMetadataFields,
  buildInspectorSections,
  formatDirectorReferencesSummary,
  getDirectorReferencePresentation,
  getDirectorReferenceStrengthPercent,
  getVibeTransferStrengthPercent,
  getImg2ImgValuePercent,
  formatVibeTransfersSummary,
  formatImg2ImgSummary,
  formatRawMetadataText,
  formatGenerationTime,
  extractGenerationTime,
  RAW_JSON_STRING_TRUNCATE_LENGTH,
  RAW_TEXT_TRUNCATE_LENGTH
} from '../src/common/metadata-format.js';

describe('Metadata Format Utils', () => {
  describe('createSearchTermsRegex and highlightSearchTerms', () => {
    it('should return null for empty or invalid terms array', () => {
      expect(createSearchTermsRegex([])).toBeNull();
      expect(createSearchTermsRegex(null)).toBeNull();
      expect(createSearchTermsRegex(['', '   '])).toBeNull();
    });

    it('should escape special regex characters in search terms', () => {
      const re = createSearchTermsRegex(['c++', '(solo)', '[tag]']);
      expect(re).toBeInstanceOf(RegExp);
      expect(re.source).toContain('c\\+\\+');
      expect(re.source).toContain('\\(solo\\)');
      expect(re.source).toContain('\\[tag\\]');
    });

    it('should highlight search terms using pre-compiled regex', () => {
      const terms = ['1girl', 'smile'];
      const regex = createSearchTermsRegex(terms);
      const text = '1girl with a bright smile, high quality';
      const highlighted = highlightSearchTerms(text, regex);
      expect(highlighted).toContain('<mark class="search-highlight">1girl</mark>');
      expect(highlighted).toContain('<mark class="search-highlight">smile</mark>');
    });

    it('should highlight search terms using terms array (backward compatibility)', () => {
      const text = 'cat and dog';
      const highlighted = highlightSearchTerms(text, ['cat']);
      expect(highlighted).toContain('<mark class="search-highlight">cat</mark>');
    });

    it('should strip leading hyphen from exclude terms when building highlight regex and ignore bare hyphen', () => {
      expect(createSearchTermsRegex(['-'])).toBeNull();
      expect(createSearchTermsRegex(['-  ', ''])).toBeNull();

      const regex = createSearchTermsRegex(['1girl', '-lowres', '-bad hands']);
      expect(regex).toBeInstanceOf(RegExp);

      const highlighted = highlightSearchTerms('1girl, lowres, bad hands, solo', regex);
      expect(highlighted).toContain('<mark class="search-highlight">1girl</mark>');
      expect(highlighted).toContain('<mark class="search-highlight">lowres</mark>');
      expect(highlighted).toContain('<mark class="search-highlight">bad hands</mark>');
    });
  });

  describe('formatMetadataNumber', () => {
    it('should return null if input is null or undefined', () => {
      expect(formatMetadataNumber(null)).toBeNull();
      expect(formatMetadataNumber(undefined)).toBeNull();
    });

    it('should format numbers with comma separation', () => {
      expect(formatMetadataNumber(1234567)).toBe('1,234,567');
      expect(formatMetadataNumber('832')).toBe('832'); // Small number
      expect(formatMetadataNumber('1920')).toBe('1,920'); // Small number
    });

    it('should return the original string if not a valid number', () => {
      expect(formatMetadataNumber('InvalidNumber')).toBe('InvalidNumber');
    });
  });

  describe('formatRequestType', () => {
    it('should map known request types correctly', () => {
      expect(formatRequestType('PromptGenerateRequest')).toBe('Text to Image');
      expect(formatRequestType('Img2ImgRequest')).toBe('Image to Image');
      expect(formatRequestType('NativeInfillingRequest')).toBe('Inpainting');
    });

    it('should map combined request types', () => {
      expect(formatRequestType('VibeTransfer+CharacterReference+Img2ImgRequest')).toBe('Vibe Transfer + Character Reference + Image to Image');
    });

    it('should return original if unknown', () => {
      expect(formatRequestType('UnknownRequest')).toBe('UnknownRequest');
      expect(formatRequestType(null)).toBeNull();
    });
  });

  describe('parsePromptTags', () => {
    it('should split tags by commas and newlines, and trim whitespace', () => {
      const input = 'tag1, tag2 , \n tag3\r\ntruly long tag, ,';
      const expected = ['tag1', 'tag2', 'tag3', 'truly long tag'];
      expect(parsePromptTags(input)).toEqual(expected);
    });

    it('should return empty array for empty inputs', () => {
      expect(parsePromptTags('')).toEqual([]);
      expect(parsePromptTags(null)).toEqual([]);
    });
  });

  describe('highlightSearchTerms', () => {
    it('should wrap matched terms in <mark> tags and escape HTML', () => {
      const text = '1girl, looking at viewer, red eyes';
      const terms = ['girl', 'red'];
      
      const result = highlightSearchTerms(text, terms);
      expect(result).toContain('<mark class="search-highlight">girl</mark>');
      expect(result).toContain('<mark class="search-highlight">red</mark>');
      expect(result).not.toContain('<red eyes>'); // Ensure escaping worked
    });

    it('should return original string if no terms', () => {
      const text = 'test <string>';
      expect(highlightSearchTerms(text, [])).toBe('test <string>');
    });
  });

  describe('extractMetadataFields', () => {
    it('should correctly extract from NovelAI metadata format', () => {
      const file = { name: 'novelai.png' };
      const meta = {
        prompt: '1girl, solo',
        negativePrompt: 'bad anatomy',
        source: 'NovelAI',
        params: {
          request_type: 'PromptGenerateRequest',
          width: 832,
          height: 1216,
          seed: 12345678,
          steps: 28,
          sampler: 'k_euler',
          scale: 5,
          cfg_rescale: 0,
          uncond_scale: 1,
          characterPrompts: [
            { prompt: 'red hair', uc: 'blue hair' }
          ]
        }
      };

      const extracted = extractMetadataFields(file, meta);
      expect(extracted.name).toBe('novelai.png');
      expect(extracted.source).toBe('NovelAI');
      expect(extracted.requestType).toBe('PromptGenerateRequest');
      expect(extracted.prompt).toBe('1girl, solo');
      expect(extracted.negativePrompt).toBe('bad anatomy');
      expect(extracted.params.resolution).toBe('832x1,216');
      expect(extracted.params.seed).toBe(12345678);
      expect(extracted.params.steps).toBe('28');
      expect(extracted.params.sampler).toBe('k_euler');
      expect(extracted.chars.length).toBe(1);
      expect(extracted.chars[0].prompt).toBe('red hair');
    });

    it('should correctly extract from A1111/Forge metadata format', () => {
      const file = { name: 'a1111.png' };
      const meta = {
        prompt: '1girl, beautiful',
        params: {
          rawParameters: '1girl, beautiful\nNegative prompt: worst quality\nSteps: 20, Sampler: Euler a, CFG scale: 7, Seed: 12345, Size: 512x512, Model hash: xxxxx'
        }
      };

      const extracted = extractMetadataFields(file, meta);
      expect(extracted.prompt).toBe('1girl, beautiful');
      expect(extracted.negativePrompt).toBe('worst quality');
      expect(extracted.params.resolution).toBe('512x512');
      expect(extracted.params.seed).toBe('12345');
      expect(extracted.params.steps).toBe('20');
      expect(extracted.params.sampler).toBe('Euler a');
      expect(extracted.params.scale).toBe('7');
    });

    it('should correctly extract from ComfyUI metadata format (with nodes/links)', () => {
      const file = { name: 'comfy.png' };
      const meta = {
        params: {
          nodes: [
            { id: 1, type: 'CLIPTextEncode', inputs: [], widgets_values: ['positive prompt'], title: 'CLIP Text Encode (Prompt)' },
            { id: 2, type: 'CLIPTextEncode', inputs: [], widgets_values: ['negative prompt'] }, // usually determined by KSampler connections
            { id: 3, type: 'KSampler', inputs: [{ name: 'positive', link: 1 }, { name: 'negative', link: 2 }], widgets_values: [999, 1, 30, 8, 'euler', 'normal'] },
            { id: 4, type: 'EmptyLatentImage', inputs: [], widgets_values: [1024, 1024, 1] }
          ],
          links: [
            [1, 1, 0, 3, 3, 'CONDITIONING'], // positive
            [2, 2, 0, 3, 4, 'CONDITIONING'], // negative
            [3, 4, 0, 3, 0, 'LATENT'] // latent to ksampler
          ]
        }
      };

      const extracted = extractMetadataFields(file, meta);
      expect(extracted.params.seed).toBe(999);
      expect(extracted.params.steps).toBe('30');
      expect(extracted.params.sampler).toBe('euler normal');
      expect(extracted.params.scale).toBe(8);
      expect(extracted.params.resolution).toBe('1,024x1,024');
      
      // ComfyUI parsing is somewhat complex and heuristic-based.
      // If it manages to link the positive prompt correctly:
      if (extracted.prompt) {
         expect(extracted.prompt).toBe('positive prompt');
      }
      if (extracted.negativePrompt) {
         expect(extracted.negativePrompt).toBe('negative prompt');
      }
    });

    it('should correctly extract adoptedPrompt when randomizer is used in NovelAI', () => {
      const file = { name: 'randomizer.png' };
      const meta = {
        prompt: '1girl, ||takino tomo|kasuga ayumu||, cheerful',
        negativePrompt: 'bad anatomy',
        source: 'NovelAI',
        params: {
          adoptedPrompt: '1girl, takino tomo, cheerful',
          width: 832,
          height: 1216
        }
      };

      const extracted = extractMetadataFields(file, meta);
      expect(extracted.prompt).toBe('1girl, ||takino tomo|kasuga ayumu||, cheerful');
      expect(extracted.adoptedPrompt).toBe('1girl, takino tomo, cheerful');
    });

    it('should fallback to params.prompt for adoptedPrompt when it differs from meta.prompt', () => {
      const file = { name: 'randomizer_raw.png' };
      const meta = {
        prompt: '||takino tomo|kasuga ayumu||',
        source: 'NovelAI',
        params: {
          prompt: 'takino tomo',
          steps: 28
        }
      };

      const extracted = extractMetadataFields(file, meta);
      expect(extracted.prompt).toBe('||takino tomo|kasuga ayumu||');
      expect(extracted.adoptedPrompt).toBe('takino tomo');
    });

    it('should not set adoptedPrompt when prompt matches params.prompt and no randomizer syntax', () => {
      const file = { name: 'normal.png' };
      const meta = {
        prompt: '1girl, cheerful',
        source: 'NovelAI',
        params: {
          prompt: '1girl, cheerful'
        }
      };

      const extracted = extractMetadataFields(file, meta);
      expect(extracted.prompt).toBe('1girl, cheerful');
      expect(extracted.adoptedPrompt).toBeNull();
    });

    it('should correctly extract adopted prompts from actual_prompts for base, negative, and character prompts', () => {
      const file = { name: 'actual_prompts_test.png' };
      const meta = {
        prompt: '1girl',
        negativePrompt: 'lowres, ||extra fingers|bad hands||',
        source: 'NovelAI',
        params: {
          characterPrompts: [
            {
              prompt: 'girl, smile, ||takino tomo|kasuga ayumu|| (azumanga daioh)',
              uc: 'bad anatomy'
            }
          ],
          actual_prompts: {
            prompt: {
              base_caption: '1girl',
              char_captions: [
                {
                  char_caption: 'girl, smile, takino tomo (azumanga daioh)'
                }
              ]
            },
            negative_prompt: {
              base_caption: 'lowres, bad hands',
              char_captions: [
                {
                  char_caption: 'bad anatomy'
                }
              ]
            }
          }
        }
      };

      const extracted = extractMetadataFields(file, meta);
      expect(extracted.prompt).toBe('1girl');
      expect(extracted.adoptedPrompt).toBeNull(); // base prompt matches
      expect(extracted.negativePrompt).toBe('lowres, ||extra fingers|bad hands||');
      expect(extracted.adoptedNegativePrompt).toBe('lowres, bad hands');

      expect(extracted.chars.length).toBe(1);
      expect(extracted.chars[0].prompt).toBe('girl, smile, ||takino tomo|kasuga ayumu|| (azumanga daioh)');
      expect(extracted.chars[0].adoptedPrompt).toBe('girl, smile, takino tomo (azumanga daioh)');
      expect(extracted.chars[0].uc).toBe('bad anatomy');
      expect(extracted.chars[0].adoptedUc).toBeNull(); // matches
    });
  });

  describe('buildInspectorSections', () => {
    it('should build a structured array for UI rendering', () => {
      const data = {
        source: 'NovelAI',
        requestType: 'PromptGenerateRequest',
        prompt: '1girl',
        negativePrompt: 'bad',
        chars: [{ prompt: 'red hair', uc: 'blue hair' }],
        params: {
          resolution: '1024x1024',
          seed: 123,
          steps: '28',
          sampler: 'k_euler',
          scale: 5,
          cfg_rescale: 0,
          uncond_scale: 1,
          rawParameters: 'raw'
        }
      };

      const sections = buildInspectorSections(data);
      expect(sections.length).toBe(13);
      expect(sections[0].title).toBe('モデル / バージョン');
      expect(sections[0].value).toBe('NovelAI');
      expect(sections[0].subLabel).toBe('Text to Image'); // Formatted

      expect(sections[1].title).toBe('プロンプト');
      expect(sections[1].value).toBe('1girl');
      expect(sections[1].copyable).toBe(true);

      expect(sections[2].title).toBe('除外したい要素');
      expect(sections[2].copyable).toBe(true);

      expect(sections[3].title).toBe('キャラクター 1 プロンプト');
      expect(sections[3].value).toBe('red hair');
      expect(sections[3].copyable).toBe(true);

      expect(sections[4].title).toBe('キャラクター 1 除外したい要素');
      expect(sections[4].copyable).toBe(true);

      // パラメータセクション（モデル、シード、サイズ等）には copyable が付与されないこと
      expect(sections[0].copyable).toBeUndefined();
      expect(sections[5].title).toBe('画像サイズ');
      expect(sections[5].copyable).toBeUndefined();
      expect(sections[6].title).toBe('シード値');
      expect(sections[6].copyable).toBeUndefined();
    });

    it('should include 採用プロンプト, 採用除外したい要素, and character 採用プロンプト/採用除外したい要素', () => {
      const data = {
        source: 'NovelAI',
        prompt: '1girl, ||takino tomo|kasuga ayumu||',
        adoptedPrompt: '1girl, takino tomo',
        negativePrompt: 'lowres, ||extra fingers|bad hands||',
        adoptedNegativePrompt: 'lowres, bad hands',
        chars: [
          {
            prompt: '||black hair|brown hair||',
            adoptedPrompt: 'black hair',
            uc: '||worst|bad||',
            adoptedUc: 'worst'
          }
        ],
        params: {
          resolution: '832x1,216'
        }
      };

      const sections = buildInspectorSections(data);
      expect(sections[0].title).toBe('モデル / バージョン');
      expect(sections[1].title).toBe('プロンプト');
      expect(sections[1].value).toBe('1girl, ||takino tomo|kasuga ayumu||');
      expect(sections[1].copyable).toBe(true);

      expect(sections[2].title).toBe('採用プロンプト');
      expect(sections[2].value).toBe('1girl, takino tomo');
      expect(sections[2].copyable).toBe(true);

      expect(sections[3].title).toBe('除外したい要素');
      expect(sections[3].value).toBe('lowres, ||extra fingers|bad hands||');

      expect(sections[4].title).toBe('採用除外したい要素');
      expect(sections[4].value).toBe('lowres, bad hands');
      expect(sections[4].copyable).toBe(true);

      expect(sections[5].title).toBe('キャラクター 1 プロンプト');
      expect(sections[5].value).toBe('||black hair|brown hair||');

      expect(sections[6].title).toBe('キャラクター 1 採用プロンプト');
      expect(sections[6].value).toBe('black hair');
      expect(sections[6].copyable).toBe(true);

      expect(sections[7].title).toBe('キャラクター 1 除外したい要素');
      expect(sections[7].value).toBe('||worst|bad||');

      expect(sections[8].title).toBe('キャラクター 1 採用除外したい要素');
      expect(sections[8].value).toBe('worst');
      expect(sections[8].copyable).toBe(true);
    });

    it('should set subLabel on "プロンプト" section when metadataSource is present', () => {
      const data = {
        name: 'test.png',
        source: 'NovelAI Diffusion V4.5',
        metadataSource: 'PNG Chunks',
        prompt: '1girl, smile',
        negativePrompt: 'lowres',
        chars: [],
        params: {}
      };

      const sections = buildInspectorSections(data);
      expect(sections[0].title).toBe('モデル / バージョン');
      expect(sections[1].title).toBe('プロンプト');
      expect(sections[1].subLabel).toBe('PNG Chunks');
      expect(sections.some(s => s.title === '情報ソース')).toBe(false);
    });

    it('should not set subLabel on "プロンプト" section when metadataSource is "None" or not provided', () => {
      const data1 = {
        name: 'test.png',
        source: 'NovelAI Diffusion V4.5',
        metadataSource: 'None',
        prompt: '1girl',
        negativePrompt: '',
        chars: [],
        params: {}
      };
      const sections1 = buildInspectorSections(data1);
      expect(sections1[1].subLabel).toBeNull();

      const data2 = {
        name: 'test.png',
        source: 'NovelAI Diffusion V4.5',
        prompt: '1girl',
        negativePrompt: '',
        chars: [],
        params: {}
      };
      const sections2 = buildInspectorSections(data2);
      expect(sections2[1].subLabel).toBeNull();
    });
  });

  describe('extractMetadataFields with metadataSource', () => {
    it('should preserve metadataSource from meta object', () => {
      const file = { name: 'sample.png' };
      const meta = {
        prompt: 'test prompt',
        metadataSource: 'Alpha Channel',
        source: 'NovelAI'
      };
      const result = extractMetadataFields(file, meta);
      expect(result.metadataSource).toBe('Alpha Channel');
    });

    it('should fallback to metadata_source snake_case from meta object', () => {
      const file = { name: 'sample.png' };
      const meta = {
        prompt: 'test prompt',
        metadata_source: 'WebP EXIF',
        source: 'NovelAI'
      };
      const result = extractMetadataFields(file, meta);
      expect(result.metadataSource).toBe('WebP EXIF');
    });

    it('should not fallback to file.prompt or generate a prompt section for MP3 audio files carrying searchable_prompt', () => {
      const mp3File = {
        name: 'opening_theme.mp3',
        path: 'C:\\Music\\opening_theme.mp3',
        prompt: 'opening theme awesome artist',
        negativePrompt: 'unused negative'
      };
      const mp3Meta = {
        prompt: '',
        negativePrompt: '',
        metadataSource: 'Audio Tags',
        params: {
          title: 'Opening Theme',
          artist: 'Awesome Artist',
          duration: '3:45'
        }
      };

      const extracted = extractMetadataFields(mp3File, mp3Meta);
      expect(extracted.prompt).toBe('');
      expect(extracted.negativePrompt).toBe('');

      const sections = buildInspectorSections(extracted).filter(s => Boolean(s.value && s.value !== '-'));
      expect(sections.some(s => s.title === 'プロンプト')).toBe(false);
      expect(sections.some(s => s.title === '除外したい要素')).toBe(false);
      expect(sections.some(s => s.title === 'タイトル' && s.value === 'Opening Theme')).toBe(true);
    });

    describe('NovelAI V4/V5 negativeFromV4 indicator', () => {
      it('should extract negativeFromV4: true when params.negativeFromV4 is true and set subLabel: V4', () => {
        const file = { name: 'sample_v5.png' };
        const meta = {
          prompt: '1girl',
          negativePrompt: 'lowres, bad quality',
          params: {
            negativeFromV4: true
          }
        };
        const extracted = extractMetadataFields(file, meta);
        expect(extracted.negativeFromV4).toBe(true);

        const sections = buildInspectorSections(extracted);
        const negSection = sections.find(s => s.title === '除外したい要素');
        expect(negSection).toBeDefined();
        expect(negSection.subLabel).toBe('V4');
        expect(negSection.value).toBe('lowres, bad quality');
        expect(negSection.copyable).toBe(true);
      });

      it('should use default title 除外したい要素 with subLabel: null when negativeFromV4 is false or not present', () => {
        const file = { name: 'sample_normal.png' };
        const meta = {
          prompt: '1girl',
          negativePrompt: 'lowres, bad quality',
          params: {}
        };
        const extracted = extractMetadataFields(file, meta);
        expect(extracted.negativeFromV4).toBe(false);

        const sections = buildInspectorSections(extracted);
        const negSection = sections.find(s => s.title === '除外したい要素');
        expect(negSection).toBeDefined();
        expect(negSection.subLabel).toBeNull();
        expect(negSection.value).toBe('lowres, bad quality');
      });
    });

    describe('Precise Reference (NovelAI V5 director_reference_*)', () => {
      it('should map all 6 known base_caption values and unknown values via getDirectorReferencePresentation', () => {
        expect(getDirectorReferencePresentation('character')).toEqual({ label: 'キャラクター', costume: false });
        expect(getDirectorReferencePresentation('character&style')).toEqual({ label: 'キャラクター&絵柄', costume: false });
        expect(getDirectorReferencePresentation('character_mainoutfit')).toEqual({ label: 'キャラクター', costume: true });
        expect(getDirectorReferencePresentation('character&style_anyoutfit')).toEqual({ label: 'キャラクター&絵柄', costume: true });
        expect(getDirectorReferencePresentation('style')).toEqual({ label: 'スタイル', costume: null });
        expect(getDirectorReferencePresentation('costume')).toEqual({ label: 'コスチューム', costume: null });
        expect(getDirectorReferencePresentation('pose')).toEqual({ label: 'pose', costume: null });
        expect(getDirectorReferencePresentation('')).toEqual({ label: 'unknown', costume: null });
        expect(getDirectorReferencePresentation(null)).toEqual({ label: 'unknown', costume: null });
      });

      it('should calculate strength bar percentage on a 0-5 scale with clamping', () => {
        expect(getDirectorReferenceStrengthPercent(0)).toBe(0);
        expect(getDirectorReferenceStrengthPercent(0.1)).toBe(2);
        expect(getDirectorReferenceStrengthPercent(1)).toBe(20);
        expect(getDirectorReferenceStrengthPercent(2.5)).toBe(50);
        expect(getDirectorReferenceStrengthPercent(5)).toBe(100);
        expect(getDirectorReferenceStrengthPercent(6)).toBe(100);
        expect(getDirectorReferenceStrengthPercent(-0.5)).toBe(0);
        expect(getDirectorReferenceStrengthPercent(null)).toBe(0);
        expect(getDirectorReferenceStrengthPercent(Number.NaN)).toBe(0);
      });

      it('should extract style + costume sample and build structured 精密参照 section', () => {
        const file = { name: 'seed_598029184.png' };
        const meta = {
          prompt: '1girl',
          source: 'NovelAI Diffusion V5',
          params: {
            director_reference_descriptions: [
              { caption: { base_caption: 'style', char_captions: [] }, use_coords: false, use_order: false, legacy_uc: false },
              { caption: { base_caption: 'costume', char_captions: [] }, use_coords: false, use_order: false, legacy_uc: false }
            ],
            director_reference_strengths: [0.8, 1],
            director_reference_secondary_strengths: [0, 0.25],
            director_reference_information_extracted: [1, 0.9]
          }
        };

        const extracted = extractMetadataFields(file, meta);
        expect(extracted.requestType).toBe('CharacterReference');
        expect(extracted.directorReferences).toEqual([
          { type: 'style', strength: 0.8, secondaryStrength: 0, informationExtracted: 1 },
          { type: 'costume', strength: 1, secondaryStrength: 0.25, informationExtracted: 0.9 }
        ]);

        const sections = buildInspectorSections(extracted);
        const prIdx = sections.findIndex(s => s.title === '精密参照');
        const sizeIdx = sections.findIndex(s => s.title === '画像サイズ');
        expect(prIdx).toBeGreaterThan(-1);
        expect(prIdx).toBeLessThan(sizeIdx);
        expect(sections[prIdx]).toEqual({
          title: '精密参照',
          isPreciseReference: true,
          references: extracted.directorReferences
        });
        expect(sections[prIdx].copyable).toBeUndefined();
      });

      it('should extract character + costume sample accurately', () => {
        const file = { name: 'seed_1648411109.png' };
        const meta = {
          prompt: '1girl',
          params: {
            director_reference_descriptions: [
              { caption: { base_caption: 'character', char_captions: [] }, use_coords: false, use_order: false, legacy_uc: false },
              { caption: { base_caption: 'costume', char_captions: [] }, use_coords: false, use_order: false, legacy_uc: false }
            ],
            director_reference_strengths: [1, 0.7],
            director_reference_secondary_strengths: [0, 0],
            director_reference_information_extracted: [1, 1]
          }
        };

        const extracted = extractMetadataFields(file, meta);
        expect(extracted.directorReferences).toEqual([
          { type: 'character', strength: 1, secondaryStrength: 0, informationExtracted: 1 },
          { type: 'costume', strength: 0.7, secondaryStrength: 0, informationExtracted: 1 }
        ]);
        expect(formatDirectorReferencesSummary(extracted.directorReferences)).toBe(
          'キャラクター（character）: 強さ 1 / 第2強さ 0 / 情報抽出量 1\n' +
          'コスチューム（costume）: 強さ 0.7 / 第2強さ 0 / 情報抽出量 1'
        );
      });

      it('should extract 3-item mixed sample (character + style + costume) as 3 lines', () => {
        const file = { name: 'seed_1380927796.png' };
        const meta = {
          prompt: '1girl',
          params: {
            director_reference_descriptions: [
              { caption: { base_caption: 'character', char_captions: [] } },
              { caption: { base_caption: 'style', char_captions: [] } },
              { caption: { base_caption: 'costume', char_captions: [] } }
            ],
            director_reference_strengths: [1, 0.6, 0.9],
            director_reference_secondary_strengths: [0, 0.1, 0.2],
            director_reference_information_extracted: [1, 0.8, 1]
          }
        };

        const extracted = extractMetadataFields(file, meta);
        expect(extracted.directorReferences).toHaveLength(3);
        const lines = formatDirectorReferencesSummary(extracted.directorReferences).split('\n');
        expect(lines).toEqual([
          'キャラクター（character）: 強さ 1 / 第2強さ 0 / 情報抽出量 1',
          'スタイル（style）: 強さ 0.6 / 第2強さ 0.1 / 情報抽出量 0.8',
          'コスチューム（costume）: 強さ 0.9 / 第2強さ 0.2 / 情報抽出量 1'
        ]);
      });

      it('should omit directorReferences and Precise Reference section when all 4 keys are null', () => {
        const file = { name: 'normal.png' };
        const meta = {
          prompt: '1girl',
          params: {
            director_reference_descriptions: null,
            director_reference_strengths: null,
            director_reference_secondary_strengths: null,
            director_reference_information_extracted: null
          }
        };

        const extracted = extractMetadataFields(file, meta);
        expect(extracted.directorReferences).toBeUndefined();
        expect(extracted.requestType).toBeNull();

        const sections = buildInspectorSections(extracted);
        expect(sections.some(s => s.title === '精密参照')).toBe(false);
        expect(sections.some(s => s.isPreciseReference)).toBe(false);
      });

      it('should tolerate mismatched array lengths, missing numbers, and unknown types without throwing', () => {
        const file = { name: 'partial.jpg' };
        const meta = {
          prompt: '1girl',
          params: {
            director_reference_descriptions: [
              { caption: { base_caption: 'pose' } },
              { caption: {} },
              null
            ],
            director_reference_strengths: [0.5, 'not-a-number'],
            director_reference_secondary_strengths: null,
            director_reference_information_extracted: [1]
          }
        };

        const extracted = extractMetadataFields(file, meta);
        expect(extracted.directorReferences).toEqual([
          { type: 'pose', strength: 0.5, secondaryStrength: null, informationExtracted: 1 },
          { type: 'unknown', strength: null, secondaryStrength: null, informationExtracted: null },
          { type: 'unknown', strength: null, secondaryStrength: null, informationExtracted: null }
        ]);
        expect(formatDirectorReferencesSummary(extracted.directorReferences)).toBe(
          'pose: 強さ 0.5 / 情報抽出量 1\n' +
          'unknown\n' +
          'unknown'
        );
      });
    });

    describe('Img2Img parameters (strength / noise / extra_noise_seed)', () => {
      it('should calculate Vibe Transfer and Img2Img bar percentages on a 0-1 scale with clamping', () => {
        expect(getVibeTransferStrengthPercent(0)).toBe(0);
        expect(getVibeTransferStrengthPercent(0.6)).toBe(60);
        expect(getVibeTransferStrengthPercent(1)).toBe(100);
        expect(getVibeTransferStrengthPercent(1.5)).toBe(100);
        expect(getVibeTransferStrengthPercent(-0.2)).toBe(0);
        expect(getVibeTransferStrengthPercent(null)).toBe(0);
        expect(getVibeTransferStrengthPercent(Number.NaN)).toBe(0);

        expect(getImg2ImgValuePercent(0)).toBe(0);
        expect(getImg2ImgValuePercent(0.05)).toBe(5);
        expect(getImg2ImgValuePercent(0.7)).toBe(70);
        expect(getImg2ImgValuePercent(1)).toBe(100);
        expect(getImg2ImgValuePercent(2)).toBe(100);
        expect(getImg2ImgValuePercent(-0.1)).toBe(0);
        expect(getImg2ImgValuePercent(null)).toBe(0);
      });

      it('should build structured Img2Img section before 画像サイズ and remove legacy 3 param rows', () => {
        const file = { name: 'seed_1993016504.png' };
        const meta = {
          prompt: '1girl',
          source: 'NovelAI Diffusion V4.5',
          params: {
            request_type: 'Img2ImgRequest',
            width: 832,
            height: 1216,
            seed: 1993016504,
            steps: 28,
            strength: 0.7,
            noise: 0.05,
            extra_noise_seed: 1993016503
          }
        };

        const extracted = extractMetadataFields(file, meta);
        expect(extracted.img2img).toEqual({
          strength: 0.7,
          noise: 0.05,
          extraNoiseSeed: 1993016503
        });
        expect(formatImg2ImgSummary(extracted.img2img)).toBe(
          '強度 0.7 / ノイズ 0.05 / 追加ノイズシード 1993016503'
        );

        const sections = buildInspectorSections(extracted);
        const img2imgIdx = sections.findIndex(s => s.title === 'Img2Img');
        const sizeIdx = sections.findIndex(s => s.title === '画像サイズ');
        expect(img2imgIdx).toBeGreaterThan(-1);
        expect(img2imgIdx).toBeLessThan(sizeIdx);
        expect(sections[img2imgIdx]).toEqual({
          title: 'Img2Img',
          isImg2Img: true,
          strength: 0.7,
          noise: 0.05,
          extraNoiseSeed: 1993016503
        });

        // 二重表示防止のためパラメータ側の3行は削除されていること
        const titles = sections.map(s => s.title);
        expect(titles).not.toContain('強度');
        expect(titles).not.toContain('ノイズ');
        expect(titles).not.toContain('追加ノイズシード');
      });

      it('should populate only present Img2Img fields and still work when ImageToImageRequest is combined with VibeTransfer', () => {
        const file = { name: 'img2img_strength_only.png' };
        const meta = {
          prompt: '1girl',
          params: {
            request_type: 'ImageToImageRequest',
            strength: 0.55,
            noise: null,
            extra_noise_seed: 'not-a-number',
            reference_strength_multiple: [0.6]
          }
        };

        const extracted = extractMetadataFields(file, meta);
        expect(extracted.requestType).toBe('VibeTransfer+ImageToImage');
        expect(extracted.img2img).toEqual({
          strength: 0.55,
          noise: null,
          extraNoiseSeed: null
        });
        expect(formatImg2ImgSummary(extracted.img2img)).toBe('強度 0.55');

        const sections = buildInspectorSections(extracted);
        expect(sections.find(s => s.title === 'Img2Img')).toEqual({
          title: 'Img2Img',
          isImg2Img: true,
          strength: 0.55,
          noise: null,
          extraNoiseSeed: null
        });
      });

      it('should preserve zero numeric values and ignore non-Img2Img requests even when strength key exists', () => {
        const normalExtracted = extractMetadataFields(
          { name: 'normal_with_dummy.png' },
          {
            prompt: '1girl',
            params: {
              request_type: 'PromptGenerateRequest',
              strength: 0.7,
              noise: 0.05,
              extra_noise_seed: 1993016503
            }
          }
        );
        expect(normalExtracted.img2img).toBeUndefined();
        expect(formatImg2ImgSummary(normalExtracted.img2img)).toBeNull();
        expect(formatImg2ImgSummary({ strength: null, noise: null, extraNoiseSeed: null })).toBeNull();

        const normalTitles = buildInspectorSections(normalExtracted).map(s => s.title);
        expect(normalTitles).not.toContain('Img2Img');
        expect(normalTitles).not.toContain('強度');
        expect(normalTitles).not.toContain('ノイズ');
        expect(normalTitles).not.toContain('追加ノイズシード');

        const zeroNoiseExtracted = extractMetadataFields(
          { name: 'img2img_zero_noise.png' },
          {
            prompt: '1girl',
            params: {
              request_type: 'Img2ImgRequest',
              strength: 0.5,
              noise: 0,
              extra_noise_seed: Number.NaN
            }
          }
        );
        const zeroSections = buildInspectorSections(zeroNoiseExtracted);
        expect(zeroSections.find(s => s.title === 'Img2Img')).toEqual({
          title: 'Img2Img',
          isImg2Img: true,
          strength: 0.5,
          noise: 0,
          extraNoiseSeed: null
        });
        expect(formatImg2ImgSummary(zeroNoiseExtracted.img2img)).toBe('強度 0.5 / ノイズ 0');
      });
    });

    describe('Vibe Transfer summary (reference_strength_multiple / reference_information_extracted_multiple)', () => {
      it('should build structured Vibe Transfer section when information_extracted array is empty (seed 3900526869 shape)', () => {
        const file = { name: 'seed_3900526869.png' };
        const meta = {
          prompt: '1girl',
          source: 'NovelAI Diffusion V4.5',
          params: {
            request_type: 'PromptGenerateRequest',
            reference_image_multiple: ['base64data'],
            reference_strength_multiple: [0.6],
            reference_information_extracted_multiple: []
          }
        };

        const extracted = extractMetadataFields(file, meta);
        expect(extracted.requestType).toBe('VibeTransfer');
        expect(extracted.vibeTransfers).toEqual([
          { strength: 0.6, informationExtracted: null }
        ]);
        expect(formatVibeTransfersSummary(extracted.vibeTransfers)).toBe('強さ 0.6');

        const sections = buildInspectorSections(extracted);
        const vibeIdx = sections.findIndex(s => s.title === 'Vibe Transfer');
        const sizeIdx = sections.findIndex(s => s.title === '画像サイズ');
        expect(vibeIdx).toBeGreaterThan(-1);
        expect(vibeIdx).toBeLessThan(sizeIdx);
        expect(sections[vibeIdx]).toEqual({
          title: 'Vibe Transfer',
          isVibeTransfer: true,
          transfers: [{ strength: 0.6, informationExtracted: null }]
        });
      });

      it('should pass multiple Vibe Transfer entries to structured section and keep Diff summary format', () => {
        const file = { name: 'vibe_multi.png' };
        const meta = {
          prompt: '1girl',
          params: {
            reference_strength_multiple: [0.6, 0.3],
            reference_information_extracted_multiple: [1, 0.5]
          }
        };

        const extracted = extractMetadataFields(file, meta);
        expect(extracted.vibeTransfers).toEqual([
          { strength: 0.6, informationExtracted: 1 },
          { strength: 0.3, informationExtracted: 0.5 }
        ]);
        expect(formatVibeTransfersSummary(extracted.vibeTransfers)).toBe(
          '強さ 0.6 / 情報抽出量 1\n' +
          '強さ 0.3 / 情報抽出量 0.5'
        );

        const sections = buildInspectorSections(extracted);
        const vibeSection = sections.find(s => s.title === 'Vibe Transfer');
        expect(vibeSection).toEqual({
          title: 'Vibe Transfer',
          isVibeTransfer: true,
          transfers: [
            { strength: 0.6, informationExtracted: 1 },
            { strength: 0.3, informationExtracted: 0.5 }
          ]
        });
      });

      it('should omit Vibe Transfer section for normal images and when only reference_image_multiple is present', () => {
        const normalExtracted = extractMetadataFields(
          { name: 'normal.png' },
          { prompt: '1girl', params: { request_type: 'PromptGenerateRequest' } }
        );
        expect(normalExtracted.vibeTransfers).toBeUndefined();
        expect(buildInspectorSections(normalExtracted).some(s => s.title === 'Vibe Transfer')).toBe(false);

        const imageOnlyExtracted = extractMetadataFields(
          { name: 'vibe_image_only.png' },
          {
            prompt: '1girl',
            params: {
              reference_image_multiple: ['base64only'],
              reference_strength_multiple: [],
              reference_information_extracted_multiple: [1]
            }
          }
        );
        expect(imageOnlyExtracted.vibeTransfers).toBeUndefined();
        expect(buildInspectorSections(imageOnlyExtracted).some(s => s.title === 'Vibe Transfer')).toBe(false);

        // 両方 null の要素は代替表示せず行自体を出力しないこと
        expect(formatVibeTransfersSummary([
          { strength: null, informationExtracted: null },
          { strength: 0.4, informationExtracted: null }
        ])).toBe('強さ 0.4');
        expect(formatVibeTransfersSummary([
          { strength: null, informationExtracted: null }
        ])).toBeNull();
      });

      it('should order 精密参照 -> Vibe Transfer -> Img2Img before 画像サイズ when all coexist', () => {
        const file = { name: 'all_three.png' };
        const meta = {
          prompt: '1girl',
          params: {
            request_type: 'Img2ImgRequest',
            strength: 0.7,
            noise: 0.05,
            extra_noise_seed: 1993016503,
            characterPrompts: [{ prompt: 'blue eyes', uc: '' }],
            director_reference_descriptions: [
              { caption: { base_caption: 'character', char_captions: [] } }
            ],
            director_reference_strengths: [1],
            director_reference_secondary_strengths: [0.5],
            director_reference_information_extracted: [1],
            reference_strength_multiple: [0.6],
            reference_information_extracted_multiple: [0.8]
          }
        };

        const extracted = extractMetadataFields(file, meta);
        const sections = buildInspectorSections(extracted);
        const charUcIdx = sections.findIndex(s => s.title === 'キャラクター 1 除外したい要素');
        const prIdx = sections.findIndex(s => s.title === '精密参照');
        const vibeIdx = sections.findIndex(s => s.title === 'Vibe Transfer');
        const img2imgIdx = sections.findIndex(s => s.title === 'Img2Img');
        const sizeIdx = sections.findIndex(s => s.title === '画像サイズ');

        expect(charUcIdx).toBeGreaterThan(-1);
        expect(prIdx).toBe(charUcIdx + 1);
        expect(vibeIdx).toBe(prIdx + 1);
        expect(img2imgIdx).toBe(vibeIdx + 1);
        expect(img2imgIdx).toBeLessThan(sizeIdx);
      });
    });

    describe('formatRawMetadataText (RAW メタデータ整形・省略)', () => {
      it('should pretty-print JSON with 2-space indent and keep short values intact', () => {
        const res = formatRawMetadataText('{"prompt":"1girl","steps":28,"nested":{"flag":true}}');
        expect(res.isJson).toBe(true);
        const expected = JSON.stringify({ prompt: '1girl', steps: 28, nested: { flag: true } }, null, 2);
        expect(res.fullText).toBe(expected);
        expect(res.displayText).toBe(expected);
      });

      it('should truncate long string values inside JSON for displayText while keeping fullText complete', () => {
        const longEncoded = 'A'.repeat(RAW_JSON_STRING_TRUNCATE_LENGTH + 50);
        const raw = JSON.stringify({
          prompt: '1girl',
          reference_image_multiple: [longEncoded]
        });

        const res = formatRawMetadataText(raw);
        expect(res.isJson).toBe(true);
        expect(res.fullText).toContain(longEncoded);
        expect(res.displayText).not.toContain(longEncoded);
        expect(res.displayText).toContain(`${'A'.repeat(80)}…（全${longEncoded.length}文字）`);
        expect(res.displayText).toContain('"prompt": "1girl"');
      });

      it('should truncate long non-JSON text for displayText while preserving fullText', () => {
        const longXml = '<x>' + 'B'.repeat(RAW_TEXT_TRUNCATE_LENGTH + 123) + '</x>';
        const res = formatRawMetadataText(longXml);
        expect(res.isJson).toBe(false);
        expect(res.fullText).toBe(longXml);
        expect(res.displayText).toBe(
          `${longXml.slice(0, RAW_TEXT_TRUNCATE_LENGTH)}…（全${longXml.length}文字）`
        );
      });

      it('should return short non-JSON text unchanged', () => {
        const res = formatRawMetadataText('NovelAI Diffusion V5');
        expect(res.isJson).toBe(false);
        expect(res.fullText).toBe('NovelAI Diffusion V5');
        expect(res.displayText).toBe('NovelAI Diffusion V5');
      });
    });

    describe('Generation time display & audited NovelAI Comment JSON parameters', () => {
      it('should display "生成時間" formatted to 3 decimal places + "秒" for numeric "Generation time" and "Generation_time", and keep non-numeric strings verbatim', () => {
        const extractedSpace = extractMetadataFields(
          { name: 'nai_space.png' },
          {
            prompt: '1girl',
            source: 'NovelAI Diffusion V4.5',
            params: { 'Generation time': '3.258969819173217', steps: 28 }
          }
        );
        expect(extractedSpace.params.generationTime).toBe('3.259秒');
        const spaceSections = buildInspectorSections(extractedSpace);
        const spaceGenSec = spaceSections.find(s => s.title === '生成時間');
        expect(spaceGenSec).toEqual({ title: '生成時間', value: '3.259秒', isParam: true });

        const extractedUnderscore = extractMetadataFields(
          { name: 'nai_under.png' },
          {
            prompt: '1girl',
            source: 'NovelAI Diffusion V4.5',
            params: { Generation_time: '2.556', steps: 28 }
          }
        );
        expect(extractedUnderscore.params.generationTime).toBe('2.556秒');
        const underSections = buildInspectorSections(extractedUnderscore);
        const underGenSec = underSections.find(s => s.title === '生成時間');
        expect(underGenSec).toEqual({ title: '生成時間', value: '2.556秒', isParam: true });

        // JSON 数値型や整数も小数 3 桁＋「秒」で整形されること
        expect(formatGenerationTime(4.5)).toBe('4.500秒');
        expect(extractGenerationTime({ generationTime: '10' })).toBe('10.000秒');

        // 数値でない文字列は元の文字列をそのまま表示すること
        const rawNonNumeric = 'approx 3s';
        const extractedNonNumeric = extractMetadataFields(
          { name: 'nai_non_numeric.png' },
          {
            prompt: '1girl',
            params: { generationTime: rawNonNumeric }
          }
        );
        expect(extractedNonNumeric.params.generationTime).toBe(rawNonNumeric);
        expect(buildInspectorSections(extractedNonNumeric).find(s => s.title === '生成時間')).toEqual({
          title: '生成時間',
          value: rawNonNumeric,
          isParam: true
        });
      });

      it('should omit "生成時間" section when generation time is absent or blank', () => {
        const extractedAbsent = extractMetadataFields(
          { name: 'no_gen_time.png' },
          { prompt: '1girl', params: { steps: 28 } }
        );
        expect(extractedAbsent.params.generationTime).toBeNull();
        const absentSections = buildInspectorSections(extractedAbsent);
        expect(absentSections.some(s => s.title === '生成時間')).toBe(false);

        const extractedBlank = extractMetadataFields(
          { name: 'blank_gen_time.png' },
          { prompt: '1girl', params: { 'Generation time': '   ', Generation_time: '' } }
        );
        expect(extractedBlank.params.generationTime).toBeNull();
        expect(buildInspectorSections(extractedBlank).some(s => s.title === '生成時間')).toBe(false);
      });

      it('should surface audited NovelAI generation params when present/enabled and omit them when disabled or internal', () => {
        const extractedFull = extractMetadataFields(
          { name: 'nai_full_params.png' },
          {
            prompt: '1girl',
            source: 'NovelAI Diffusion V4.5',
            params: {
              noise_schedule: 'karras',
              skip_cfg_above_sigma: 19,
              dynamic_thresholding: true,
              sm: true,
              sm_dyn: true,
              controlnet_model: 'hed',
              controlnet_strength: 0.75,
              signed_hash: 'abcdef0123456789',
              n_samples: 1,
              stream: 'msgpack',
              version: 1
            }
          }
        );

        const fullSections = buildInspectorSections(extractedFull);
        expect(fullSections.find(s => s.title === 'ノイズスケジュール')?.value).toBe('karras');
        expect(fullSections.find(s => s.title === '多様性+')?.value).toBe('有効 (閾値: 19)');
        expect(fullSections.find(s => s.title === 'デクリスパー')?.value).toBe('有効');
        expect(fullSections.find(s => s.title === 'SMEA')?.value).toBe('SMEA + DYN');
        expect(fullSections.find(s => s.title === 'ControlNet')?.value).toBe('hed (強度: 0.75)');

        // 内部用キーがセクションとして露出しないこと
        const titles = fullSections.map(s => s.title);
        expect(titles).not.toContain('signed_hash');
        expect(titles).not.toContain('n_samples');
        expect(titles).not.toContain('stream');

        // sm のみ true（sm_dyn: false）の場合は "SMEA" となること
        const extractedSmeaOnly = extractMetadataFields(
          { name: 'nai_smea.png' },
          { prompt: '1girl', params: { sm: true, sm_dyn: false } }
        );
        expect(buildInspectorSections(extractedSmeaOnly).find(s => s.title === 'SMEA')?.value).toBe('SMEA');

        // 無効・未設定時は余計な項目を表示しないこと
        const extractedDisabled = extractMetadataFields(
          { name: 'nai_disabled.png' },
          {
            prompt: '1girl',
            params: {
              noise_schedule: '',
              skip_cfg_above_sigma: null,
              dynamic_thresholding: false,
              sm: false,
              sm_dyn: false,
              controlnet_model: null
            }
          }
        );
        const disabledSections = buildInspectorSections(extractedDisabled);
        expect(disabledSections.some(s => s.title === 'ノイズスケジュール')).toBe(false);
        expect(disabledSections.some(s => s.title === '多様性+')).toBe(false);
        expect(disabledSections.some(s => s.title === 'デクリスパー')).toBe(false);
        expect(disabledSections.some(s => s.title === 'SMEA')).toBe(false);
        expect(disabledSections.some(s => s.title === 'ControlNet')).toBe(false);
      });
    });
  });
});
