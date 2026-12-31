import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_PET_MAX_FRAME_BYTES,
  BOT_PET_PACK_DIMENSION,
  BOT_PET_PACK_STATES,
  BotPetName,
  CustomBotPetId,
  customBotPetStyle,
  isValidCustomBotPetId,
  type BotPetPackData,
  type BotPetPackFormat,
  type BotPetPackState,
  type BotPetStyle,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { StackActions, useNavigation } from "@react-navigation/native";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Image, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import type { MessageResolver } from "../../i18n/messages";
import { estimateBase64ByteSize } from "../../lib/base64";
import { cn } from "../../lib/cn";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { setPreferredBotEnvironmentId } from "../../state/bot";
import {
  useBotPetActions,
  useFetchCustomBotPetPack,
  useMergedBotPetCatalog,
} from "../../state/botPets";
import { disambiguateCustomBotPetId, slugifyMobileBotPetId } from "../../state/botPets.logic";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { appendComposerDraftText, getComposerDraftSnapshot } from "../../state/use-composer-drafts";

export { slugifyMobileBotPetId };
import { BotPetIcon } from "../bot/BotPetIcon";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";

const isBotPetName = Schema.is(BotPetName);

const STATE_ACCENT_DOT: Readonly<Partial<Record<BotPetPackState, string>>> = {
  working: "bg-adaptive-sky-600-400",
  attention: "bg-warning-foreground",
  stuck: "bg-danger-foreground",
  celebrate: "bg-adaptive-emerald-600-400",
};

export function formatMobilePetKilobytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export interface MobilePickedBotPetPhoto {
  readonly base64: string;
  readonly previewUri: string;
  readonly sizeBytes: number;
  readonly fileName: string | null;
}

export type PickMobileBotPetPhotoResult =
  | { readonly kind: "canceled" }
  | { readonly kind: "picked"; readonly photo: MobilePickedBotPetPhoto }
  | { readonly kind: "error"; readonly message: string };

async function removeTempManipulatedFile(uri: string): Promise<void> {
  try {
    const { File } = await import("expo-file-system");
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {}
}

/**
 * Picks a square-cropped photo from the native photo library and converts it into a static
 * 128x128 WebP frame fitting within the custom Bot pet byte cap.
 */
export async function pickAndResizeMobileBotPetPhoto(
  resolve: MessageResolver,
): Promise<PickMobileBotPetPhotoResult> {
  const endHandoff = beginForegroundHandoff();
  try {
    const imagePicker = await import("expo-image-picker");
    const picked = await imagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.9,
    });
    if (picked.canceled || !picked.assets || picked.assets.length === 0) {
      return { kind: "canceled" };
    }
    const asset = picked.assets[0]!;
    const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
    const context = ImageManipulator.manipulate(asset.uri, {
      maxWidth: BOT_PET_PACK_DIMENSION * 2,
      maxHeight: BOT_PET_PACK_DIMENSION * 2,
    }).resize({
      width: BOT_PET_PACK_DIMENSION,
      height: BOT_PET_PACK_DIMENSION,
    });
    let image;
    try {
      image = await context.renderAsync();
    } finally {
      context.release();
    }
    try {
      for (const quality of [0.85, 0.7, 0.55]) {
        const resized = await image.saveAsync({
          format: SaveFormat.WEBP,
          compress: quality,
          base64: true,
        });
        if (resized.uri !== asset.uri) {
          await removeTempManipulatedFile(resized.uri);
        }
        const base64 = resized.base64?.trim() ?? "";
        if (base64.length === 0) continue;
        const sizeBytes = estimateBase64ByteSize(base64);
        if (sizeBytes > 0 && sizeBytes <= BOT_PET_MAX_FRAME_BYTES) {
          return {
            kind: "picked",
            photo: {
              base64,
              previewUri: `data:image/webp;base64,${base64}`,
              sizeBytes,
              fileName: asset.fileName?.trim() || null,
            },
          };
        }
      }
    } finally {
      image.release();
    }
    return {
      kind: "error",
      message: resolve(msg`Could not compress this photo within the custom pet size limit.`),
    };
  } catch (error) {
    return {
      kind: "error",
      message:
        errorDisplayMessage(error, resolve) ?? resolve(msg`Could not open the photo library.`),
    };
  } finally {
    endHandoff();
  }
}

export type BotPetCreatorSheetProps =
  | {
      readonly mode: "create";
      readonly environmentId: EnvironmentId;
      readonly botThreadId: ThreadId | null;
      readonly onSaved: (style: BotPetStyle) => void;
      readonly onClose: () => void;
    }
  | {
      readonly mode: "edit";
      readonly environmentId: EnvironmentId;
      readonly botThreadId: ThreadId | null;
      readonly pet: {
        readonly id: CustomBotPetId;
        readonly name: string;
        readonly format: BotPetPackFormat;
        readonly digest: BotPetPackData["manifest"]["digest"];
        readonly sizeBytes: number;
        readonly updatedAt?: BotPetPackData["manifest"]["updatedAt"] | undefined;
        readonly states?: BotPetPackData["manifest"]["states"] | undefined;
      };
      readonly onSaved: (style: BotPetStyle) => void;
      readonly onClose: () => void;
    };

/**
 * Native mobile photo-to-pet creator and custom pet editor: supports picking and cropping a photo
 * into a static 128x128 WebP pet, renaming existing pets with 5-state previews, replacing photos,
 * syncing across connected machines, and handing off to `/t3-bot-pet-creator` for AI stylization.
 */
export function BotPetCreatorSheet(props: BotPetCreatorSheetProps) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { themeVariables } = useAppearancePreferences();

  const mergedCatalog = useMergedBotPetCatalog();
  const { upsert, reconcileConnected } = useBotPetActions();
  const fetchPack = useFetchCustomBotPetPack();
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });

  const editingPet = props.mode === "edit" ? props.pet : null;
  const [name, setName] = useState(editingPet?.name ?? "");
  const [customId, setCustomId] = useState<string>(editingPet?.id ?? "");
  const [idEditedManually, setIdEditedManually] = useState(editingPet !== null);
  const [pickedPhoto, setPickedPhoto] = useState<MobilePickedBotPetPhoto | null>(null);
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [stylizing, setStylizing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [packLoadState, setPackLoadState] = useState<{
    readonly forKey: string;
    readonly pack: BotPetPackData | null;
  } | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const editSourceEnvId =
    editingPet !== null
      ? (mergedCatalog.sourceEnvIdByPetId.get(editingPet.id) ??
        mergedCatalog.sourceEnvIdByDigest.get(editingPet.digest) ??
        props.environmentId)
      : null;

  const packFetchKey =
    editingPet !== null && editSourceEnvId !== null
      ? `${editSourceEnvId}:${editingPet.id}:${editingPet.digest}:${reloadNonce}`
      : null;

  const loadExistingPack = useEffectEvent(
    (
      fetchKey: string,
      environmentId: EnvironmentId,
      id: CustomBotPetId,
      digest: BotPetPackData["manifest"]["digest"],
    ) => {
      let cancelled = false;
      void fetchPack({ environmentId, id, digest }).then((pack) => {
        if (cancelled) return;
        setPackLoadState({ forKey: fetchKey, pack });
        if (pack === null) {
          setErrorMessage(m(msg`Could not load existing pet frames. Replace the photo or retry.`));
        }
      });
      return () => {
        cancelled = true;
      };
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads existing custom pet frame bytes when editing a saved pet
  useEffect(() => {
    if (packFetchKey === null || editingPet === null || editSourceEnvId === null) return;
    return loadExistingPack(packFetchKey, editSourceEnvId, editingPet.id, editingPet.digest);
  }, [editSourceEnvId, editingPet, packFetchKey]);

  const loadedPack =
    packFetchKey !== null && packLoadState?.forKey === packFetchKey ? packLoadState.pack : null;
  const loadingPack =
    packFetchKey !== null && (packLoadState === null || packLoadState.forKey !== packFetchKey);

  const stateLabels: Readonly<Record<BotPetPackState, string>> = {
    idle: gt`Idle`,
    working: gt`Working`,
    attention: gt`Attention`,
    stuck: gt`Stuck`,
    celebrate: gt`Celebrate`,
  };

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (editingPet === null && !idEditedManually) {
      setCustomId(
        nextName.trim().length > 0
          ? disambiguateCustomBotPetId(slugifyMobileBotPetId(nextName), mergedCatalog.activeById)
          : "",
      );
    }
  };

  const handlePickPhoto = async () => {
    if (picking || saving) return;
    setPicking(true);
    setErrorMessage(null);
    const result = await pickAndResizeMobileBotPetPhoto(m);
    setPicking(false);
    if (result.kind === "canceled") return;
    if (result.kind === "error") {
      setErrorMessage(result.message);
      return;
    }
    setPickedPhoto(result.photo);
    if (editingPet === null && name.trim().length === 0) {
      const stem = (result.photo.fileName ?? "").replace(/\.[^.]+$/, "").trim();
      const suggested = stem.length > 0 ? stem.slice(0, 64) : gt`My Pet`;
      setName(suggested);
      if (!idEditedManually) {
        setCustomId(
          disambiguateCustomBotPetId(slugifyMobileBotPetId(suggested), mergedCatalog.activeById),
        );
      }
    }
  };

  const effectiveId = (editingPet?.id ?? customId).trim().toLowerCase();
  const trimmedName = name.trim();
  const hasFramesToSave = pickedPhoto !== null || loadedPack !== null;
  const canSave =
    !picking &&
    !saving &&
    !stylizing &&
    hasFramesToSave &&
    isBotPetName(trimmedName) &&
    isValidCustomBotPetId(effectiveId);

  const handleSave = async () => {
    if (!canSave) return;
    const format = pickedPhoto !== null ? "webp" : loadedPack?.manifest.format;
    const frames = pickedPhoto !== null ? { idle: pickedPhoto.base64 } : loadedPack?.frames;
    if (format === undefined || frames === undefined) return;
    setSaving(true);
    setErrorMessage(null);
    const result = await upsert({
      environmentId: props.environmentId,
      input: {
        id: CustomBotPetId.make(effectiveId),
        name: BotPetName.make(trimmedName),
        format,
        frames,
        ...(editingPet !== null
          ? {
              ...(editingPet.updatedAt !== undefined
                ? { expectedUpdatedAt: editingPet.updatedAt }
                : {}),
              expectedDigest: editingPet.digest,
            }
          : { createOnly: true }),
      },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        setErrorMessage(
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
            gt`Could not save custom Bot pet.`,
        );
      }
      return;
    }
    void reconcileConnected({}).catch(() => undefined);
    props.onSaved(customBotPetStyle(result.value.id));
    props.onClose();
  };

  const handleStylizeWithBotSkill = async () => {
    if (saving || stylizing) return;
    let botThreadId = props.botThreadId;
    if (botThreadId === null) {
      setStylizing(true);
      setErrorMessage(null);
      const ensured = await ensureBot({ environmentId: props.environmentId, input: {} });
      setStylizing(false);
      if (ensured._tag !== "Success") {
        if (!isAtomCommandInterrupted(ensured)) {
          setErrorMessage(
            errorDisplayMessage(squashAtomCommandFailure(ensured), m) ??
              gt`Could not send task to Bot`,
          );
        }
        return;
      }
      botThreadId = ensured.value.threadId;
    }
    const prompt =
      editingPet !== null
        ? gt`/t3-bot-pet-creator Help me stylize or redraw my custom Bot pet "${{ name: trimmedName || editingPet.name }}" (${{ id: editingPet.id }}).`
        : gt`/t3-bot-pet-creator Help me create a custom Bot pet from a photo. I will attach the photo next.`;
    const draftKey = scopedThreadKey(props.environmentId, botThreadId);
    const existingDraft = getComposerDraftSnapshot(draftKey).text;
    appendComposerDraftText(draftKey, existingDraft.trim() === "" ? prompt : `\n\n${prompt}`);
    setPreferredBotEnvironmentId(props.environmentId);
    props.onClose();
    navigation.dispatch(StackActions.push("Bot", { environmentId: props.environmentId }));
  };

  const sheetTitle = editingPet !== null ? gt`Edit custom pet` : gt`Create custom pet`;
  const previewFormatLabel =
    pickedPhoto !== null
      ? gt`WEBP · ${{ size: formatMobilePetKilobytes(pickedPhoto.sizeBytes) }}`
      : editingPet !== null
        ? gt`${{ format: editingPet.format.toUpperCase() }} · ${{ size: formatMobilePetKilobytes(editingPet.sizeBytes) }}`
        : gt`Square 128×128 static WebP, synced across connected machines.`;

  return (
    <Sheet
      title={sheetTitle}
      onClose={props.onClose}
      dismissDisabled={saving || stylizing}
      expanded
    >
      <ScrollView
        nestedScrollEnabled
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <Text className="text-xs leading-relaxed text-foreground-muted">
          {editingPet !== null
            ? gt`Rename your custom pet, preview all 5 visual states, or replace its photo. Changes sync automatically across connected machines.`
            : gt`Choose a photo to crop into a crisp 128×128 pet icon reused across all states, or use Bot Skill for a 5-state redraw. Custom pets sync automatically across all connected machines.`}
        </Text>

        <View className="flex-row items-center justify-between gap-3 rounded-2xl border border-border bg-card px-4 py-3">
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-sm font-t3-medium text-foreground" numberOfLines={1}>
              {pickedPhoto !== null
                ? (pickedPhoto.fileName ?? gt`Selected photo`)
                : editingPet !== null
                  ? editingPet.name
                  : gt`Choose a photo`}
            </Text>
            <Text className="text-2xs text-foreground-muted" numberOfLines={2}>
              {previewFormatLabel}
            </Text>
          </View>
          <Button
            label={pickedPhoto !== null || editingPet !== null ? gt`Replace photo` : gt`Pick photo`}
            size="inline"
            tone="secondary"
            loading={picking}
            disabled={picking || saving || stylizing}
            onPress={() => void handlePickPhoto()}
          />
        </View>

        {editingPet !== null || pickedPhoto !== null ? (
          <View className="gap-2">
            <Text className="text-xs font-t3-semibold text-foreground-muted">
              {gt`State previews`}
            </Text>
            <View className="flex-row justify-between gap-1.5 rounded-2xl border border-border/70 bg-card p-3">
              {BOT_PET_PACK_STATES.map((state) => {
                const dotClass = STATE_ACCENT_DOT[state];
                return (
                  <View key={state} className="flex-1 items-center gap-1.5">
                    <View className="relative size-12 items-center justify-center rounded-xl border border-border/50 bg-screen">
                      {pickedPhoto !== null ? (
                        <>
                          <Image
                            source={{ uri: pickedPhoto.previewUri }}
                            style={{ width: 34, height: 34 }}
                            resizeMode="contain"
                            accessibilityIgnoresInvertColors
                          />
                          {dotClass !== undefined ? (
                            <View
                              className={cn("absolute right-1 top-1 size-2 rounded-full", dotClass)}
                            />
                          ) : null}
                        </>
                      ) : editingPet !== null ? (
                        <BotPetIcon
                          petStyle={customBotPetStyle(editingPet.id)}
                          visualState={state}
                          animated
                          size={34}
                          color={themeVariables["--color-icon"]}
                        />
                      ) : null}
                    </View>
                    <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
                      {stateLabels[state]}
                    </Text>
                  </View>
                );
              })}
            </View>
            {editingPet !== null && pickedPhoto !== null && (editingPet.states?.length ?? 0) > 1 ? (
              <Text className="text-2xs text-warning-foreground">
                {gt`Saving this photo replaces the existing multi-state frames with a single image.`}
              </Text>
            ) : null}
            {editingPet !== null && loadingPack && pickedPhoto === null ? (
              <Text className="text-2xs text-foreground-muted">{gt`Loading pet frames…`}</Text>
            ) : null}
            {editingPet !== null && !loadingPack && loadedPack === null && pickedPhoto === null ? (
              <View className="flex-row items-center justify-between gap-2">
                <Text className="min-w-0 flex-1 text-2xs text-warning-foreground">
                  {gt`Original frames could not be loaded.`}
                </Text>
                <Button
                  label={gt`Retry`}
                  size="inline"
                  tone="secondary"
                  onPress={() => {
                    setErrorMessage(null);
                    setReloadNonce((n) => n + 1);
                  }}
                />
              </View>
            ) : null}
          </View>
        ) : null}

        <View className="gap-3">
          <View className="gap-1.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Pet name`}</Text>
            <AppTextInput
              accessibilityLabel={gt`Pet name`}
              value={name}
              onChangeText={handleNameChange}
              placeholder={gt`Mochi`}
              editable={!saving}
              maxLength={64}
              returnKeyType="done"
              className="min-h-12 rounded-xl border border-border px-3 py-2 text-base text-foreground"
            />
          </View>

          <View className="gap-1.5">
            <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Pet ID`}</Text>
            {editingPet !== null ? (
              <View className="min-h-11 justify-center rounded-xl border border-border/60 bg-subtle px-3 py-2">
                <Text className="font-mono text-sm text-foreground-muted">{editingPet.id}</Text>
              </View>
            ) : (
              <AppTextInput
                accessibilityLabel={gt`Pet ID`}
                value={customId}
                onChangeText={(value) => {
                  setIdEditedManually(true);
                  setCustomId(value);
                }}
                placeholder="mochi"
                editable={!saving}
                autoCapitalize="none"
                autoCorrect={false}
                maxLength={48}
                returnKeyType="done"
                className="min-h-12 rounded-xl border border-border px-3 py-2 font-mono text-sm text-foreground"
              />
            )}
          </View>
        </View>

        {errorMessage !== null ? (
          <Text className="text-xs text-danger-foreground">{errorMessage}</Text>
        ) : null}

        <View className="gap-2.5 pt-1">
          <Button
            label={editingPet !== null ? gt`Save changes` : gt`Save & use pet`}
            tone="primary"
            loading={saving}
            disabled={!canSave}
            onPress={() => void handleSave()}
          />
          <Button
            label={gt`Stylize with Bot Skill`}
            tone="secondary"
            loading={stylizing}
            disabled={saving || stylizing}
            onPress={() => void handleStylizeWithBotSkill()}
          />
          <Button
            label={gt`Cancel`}
            tone="text"
            disabled={saving || stylizing}
            onPress={props.onClose}
          />
        </View>
      </ScrollView>
    </Sheet>
  );
}
