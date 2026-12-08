import { useUiTranslation } from "~/hooks/useUiTranslation";
import type { EnvironmentSpeechModel, SpeechBenchmarkTier } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { useClientSettings } from "../../hooks/useSettings";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { compareLanguageLabels, languageLabel } from "./SpeechLanguageSelect";

const commonLanguages = [
  "en",
  "zh",
  "hi",
  "es",
  "fr",
  "bn",
  "pt",
  "id",
  "ur",
  "ru",
  "de",
  "ja",
  "mr",
  "vi",
  "te",
  "sw",
  "ha",
  "tr",
  "tl",
  "ta",
  "jw",
  "ko",
  "am",
  "th",
  "it",
  "gu",
  "kn",
  "yo",
];

export function orderSpeechLanguages(
  languages: readonly string[],
  preferred: readonly string[],
  locale = "en",
) {
  const order = [...new Set([...preferred, ...commonLanguages])];
  const rank = new Map(order.map((code, index) => [code, index]));
  return languages.toSorted(
    (left, right) =>
      (rank.get(left) ?? order.length) - (rank.get(right) ?? order.length) ||
      compareLanguageLabels(left, right, locale),
  );
}

export function ModelBenchmarks({
  model,
  languages,
  tier,
  facts,
}: {
  model: EnvironmentSpeechModel;
  languages: readonly string[];
  tier: SpeechBenchmarkTier | undefined;
  /** Plain facts, such as language count and size, shown after the scores. */
  facts: readonly string[];
}) {
  const t = useUiTranslation();
  const locale = useClientSettings((settings) => settings.uiLanguage);
  const decimal = new Intl.NumberFormat(useFormattingLocale(), { maximumFractionDigits: 2 });
  const data = model.benchmark;
  const seconds = tier === undefined ? undefined : data?.secondsPer30s[tier];
  const visible = !data
    ? []
    : languages.length
      ? languages
      : [model.languages.find((code) => data.accuracy[code]) ?? model.languages[0]].filter(
          (code): code is string => code !== undefined,
        );
  return (
    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
      {visible.map((code) => {
        const score = data?.accuracy[code];
        return (
          <span key={code}>
            {languageLabel(code, locale)}:{" "}
            {score ? (
              <>
                <strong className="font-medium text-foreground">{score.grade}</strong>{" "}
                {t("({percent}% error)", { percent: decimal.format(score.errorPercent) })}
              </>
            ) : (
              t("not benchmarked")
            )}
          </span>
        );
      })}
      {data ? (
        <span>
          {seconds === undefined ? (
            <T>Speed: update server for this benchmark</T>
          ) : seconds === null ? (
            <T>Speed: not benchmarked</T>
          ) : (
            <T>
              Speed:{" "}
              <strong className="font-medium text-foreground">
                <Var>{decimal.format(seconds)}</Var> s
              </strong>{" "}
              / 30 s
            </T>
          )}
        </span>
      ) : null}
      {facts.map((fact) => (
        <span key={fact}>{fact}</span>
      ))}
    </div>
  );
}
