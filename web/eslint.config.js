// @ts-check
const eslint = require('@eslint/js');
const { defineConfig } = require('eslint/config');
const tseslint = require('typescript-eslint');
const angular = require('angular-eslint');

module.exports = defineConfig([
  { ignores: ['src/app/api/schema.d.ts'] },
  {
    files: ['**/*.ts'],
    extends: [
      eslint.configs.recommended,
      tseslint.configs.recommended,
      tseslint.configs.stylistic,
      angular.configs.tsRecommended,
    ],
    processor: angular.processInlineTemplates,
    rules: {
      // Il token del gruppo non deve mai finire nella console.
      'no-console': 'error',
      'no-restricted-syntax': [
        'error',
        { selector: "MemberExpression[property.name=/^(innerHTML|outerHTML)$/]", message: 'Vietato: niente HTML da stringhe (CSP e Trusted Types).' },
        { selector: "CallExpression[callee.property.name=/^bypassSecurityTrust/]", message: 'Vietato aggirare la sanitizzazione di Angular.' },
        { selector: "CallExpression[callee.property.name='insertAdjacentHTML']", message: 'Vietato: niente HTML da stringhe.' },
        {
          // $localize traduce un testo quando lo valuta: a livello di modulo girerebbe prima di loadTranslations()
          // in main.ts (vedi core/i18n/language.ts). Va messo in funzioni, getter o campi delle classi.
          selector:
            "TaggedTemplateExpression[tag.name='$localize']:not(:function TaggedTemplateExpression):not(PropertyDefinition TaggedTemplateExpression)",
          message: '$localize a livello di modulo: spostarlo in una funzione o in un getter.',
        },
      ],
      '@angular-eslint/directive-selector': [
        'error',
        {
          type: 'attribute',
          prefix: 'app',
          style: 'camelCase',
        },
      ],
      '@angular-eslint/component-selector': [
        'error',
        {
          type: 'element',
          prefix: 'app',
          style: 'kebab-case',
        },
      ],
    },
  },
  {
    files: ['**/*.html'],
    extends: [angular.configs.templateRecommended, angular.configs.templateAccessibility],
    rules: {},
  },
]);
