import { SC2_LOCALES } from '@modkit/blizzard-starcraft2/strings/core';

export const recoveredTriggerLocales = SC2_LOCALES.map(({ id }) => id);

const english = ['Recovered Galaxy', 'Triggers', 'Functions', 'Conditions', 'Actions', 'Variables'];
const translations = new Map([
  [
    'deDE',
    [
      'Wiederhergestelltes Galaxy',
      'Auslöser',
      'Funktionen',
      'Bedingungen',
      'Aktionen',
      'Variablen',
    ],
  ],
  [
    'esES',
    ['Galaxy recuperado', 'Activadores', 'Funciones', 'Condiciones', 'Acciones', 'Variables'],
  ],
  [
    'esMX',
    ['Galaxy recuperado', 'Activadores', 'Funciones', 'Condiciones', 'Acciones', 'Variables'],
  ],
  ['frFR', ['Galaxy récupéré', 'Déclencheurs', 'Fonctions', 'Conditions', 'Actions', 'Variables']],
  ['itIT', ['Galaxy recuperato', 'Attivatori', 'Funzioni', 'Condizioni', 'Azioni', 'Variabili']],
  ['koKR', ['복구된 Galaxy', '트리거', '함수', '조건', '동작', '변수']],
  ['plPL', ['Odzyskany Galaxy', 'Wyzwalacze', 'Funkcje', 'Warunki', 'Akcje', 'Zmienne']],
  ['ptBR', ['Galaxy recuperado', 'Gatilhos', 'Funções', 'Condições', 'Ações', 'Variáveis']],
  ['ruRU', ['Восстановленный Galaxy', 'Триггеры', 'Функции', 'Условия', 'Действия', 'Переменные']],
  ['zhCN', ['已恢复的 Galaxy', '触发器', '函数', '条件', '动作', '变量']],
  ['zhTW', ['已還原的 Galaxy', '觸發器', '函式', '條件', '動作', '變數']],
]);

const sharedDefinitions = new Map([
  ['deDE', 'Gemeinsame Definitionen'],
  ['esES', 'Definiciones compartidas'],
  ['esMX', 'Definiciones compartidas'],
  ['frFR', 'Définitions communes'],
  ['itIT', 'Definizioni condivise'],
  ['koKR', '공통 정의'],
  ['plPL', 'Wspólne definicje'],
  ['ptBR', 'Definições compartilhadas'],
  ['ruRU', 'Общие определения'],
  ['zhCN', '共享定义'],
  ['zhTW', '共用定義'],
]);

export function recoveredTriggerLabel(label, locale) {
  if (label === 'Shared definitions') return sharedDefinitions.get(locale) ?? label;
  return translations.get(locale)?.[english.indexOf(label)] ?? label;
}
