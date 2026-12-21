import { fileSize } from '@synapsedesk/client-logic';
import { getCameraPermissionsAsync } from 'expo-image-picker';
import {
  CameraIcon,
  CameraOffIcon,
  CircleAlertIcon,
  ExternalLinkIcon,
  FileIcon,
  FileTextIcon,
  ImageIcon,
  PaperclipIcon,
  RotateCwIcon,
  XIcon,
} from 'lucide-react-native';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  Linking,
  View,
  useWindowDimensions,
} from 'react-native';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Sheet, SheetAction } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import {
  pickFiles,
  pickPhotos,
  takePhoto,
  type Attachment,
  type Attachments,
  type Picked,
} from '@/lib/attachments';
import { cn } from '@/lib/utils';

/**
 * The room after a file name drawn on one line (with `overflow-visible` on
 * it), in the thread's chips and the picker's rows.
 */
export function useFileNameRoom() {
  const { fontScale } = useWindowDimensions();
  // Android's one-line ellipsis draws past the width it measured, more as the font grows.
  return { marginRight: 6 * fontScale };
}

/** What a file may be, said where files are chosen. */
export const FILE_HINT =
  'PDF, Word, Excel, images, CSV or text. Up to 5 files, 10 MB each.';

/** Said in place of the hint once a message holds five files. */
export const FULL_HINT = '5 of 5 files. Remove one to attach another.';

/**
 * Attaching files: the "Attach files" sheet (Files, Photos, Camera, with the
 * limits under its title) and, when the camera isn't allowed, the warning
 * that says so. The warning goes once the camera is allowed (read again when
 * the app returns to the front) or when `clearCameraOff` is called.
 *
 * @example const attach = useAttachPicker(files); … attach.open()
 */
export function useAttachPicker(files: Attachments) {
  const [open, setOpen] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);

  useEffect(() => {
    if (!cameraOff) return;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      void getCameraPermissionsAsync().then((permission) => {
        if (permission.granted) setCameraOff(false);
      });
    });
    return () => subscription.remove();
  }, [cameraOff]);

  const choose = (pick: () => Promise<Picked[] | 'denied'>) => {
    setOpen(false);
    void pick().then((picked) => {
      if (picked === 'denied') setCameraOff(true);
      else files.add(picked);
    });
  };

  return {
    open: () => setOpen(true),
    clearCameraOff: () => setCameraOff(false),
    sheet: (
      <Sheet
        title="Attach files"
        description={FILE_HINT}
        open={open}
        onClose={() => setOpen(false)}
      >
        <SheetAction
          label="Files"
          icon={FileIcon}
          onPress={() => choose(pickFiles)}
        />
        <SheetAction
          label="Photos"
          icon={ImageIcon}
          onPress={() => choose(() => pickPhotos(files.room))}
        />
        <SheetAction
          label="Camera"
          icon={CameraIcon}
          onPress={() => choose(takePhoto)}
        />
      </Sheet>
    ),
    cameraOff: cameraOff && <CameraOff />,
  };
}

/** The camera isn't allowed: says so, with Android settings. */
export function CameraOff() {
  return (
    <Alert variant="warning" icon={CameraOffIcon}>
      <AlertTitle>Camera access is off</AlertTitle>
      <AlertDescription>
        To take a photo here, allow the camera in Android settings. You can
        still attach a photo from Photos.
      </AlertDescription>
      <Button
        variant="outline"
        size="sm"
        className="mt-2 self-start"
        onPress={() => void Linking.openSettings()}
      >
        <Icon as={ExternalLinkIcon} className="size-4" />
        <Text>Open Android settings</Text>
      </Button>
    </Alert>
  );
}

/** The paperclip, named "Attach files", off once the message is full. */
export function AttachButton({
  full,
  disabled = false,
  onPress,
}: {
  full: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID="attach"
      variant="ghost"
      size="icon"
      accessibilityLabel="Attach files"
      accessibilityHint={full ? FULL_HINT : undefined}
      disabled={full || disabled}
      onPress={onPress}
    >
      <Icon as={PaperclipIcon} className="size-4 text-muted-foreground" />
    </Button>
  );
}

/** Files on their way: each with its progress, its problem, Retry and remove. */
export function AttachmentList({ files }: { files: Attachments }) {
  if (files.items.length === 0) return null;
  return (
    <View accessibilityLabel="Attachments" className="gap-2">
      {files.items.map((item) => (
        <AttachmentRow
          key={item.key}
          item={item}
          onRetry={() => files.retry(item.key)}
          onRemove={() => files.remove(item.key)}
        />
      ))}
    </View>
  );
}

function AttachmentRow({
  item,
  onRetry,
  onRemove,
}: {
  item: Attachment;
  onRetry: () => void;
  onRemove: () => void;
}) {
  const bad = item.state !== 'uploading' && item.state !== 'done';
  const room = useFileNameRoom();
  return (
    <View
      className={cn(
        'flex-row items-center gap-3 rounded-md border border-border bg-background px-3 py-2',
        bad && 'border-destructive-border',
      )}
    >
      {item.state === 'uploading' ? (
        <ActivityIndicator size="small" />
      ) : (
        <Icon
          as={bad ? CircleAlertIcon : FileTextIcon}
          className={cn(
            'size-4',
            bad ? 'text-destructive' : 'text-muted-foreground',
          )}
        />
      )}
      <View className="min-w-0 flex-1 gap-1">
        {/* Shortened in the middle, as the thread's chips: the extension shows. */}
        <Text
          numberOfLines={1}
          ellipsizeMode="middle"
          style={room}
          className="overflow-visible text-sm font-medium"
        >
          {item.name}
        </Text>
        <Meta item={item} />
      </View>
      {item.state === 'failed' && (
        <Button variant="outline" size="sm" onPress={onRetry}>
          <Icon as={RotateCwIcon} className="size-4" />
          <Text>Retry</Text>
        </Button>
      )}
      <Button
        variant="ghost"
        size="icon"
        accessibilityLabel={`Remove ${item.name}`}
        onPress={onRemove}
      >
        <Icon as={XIcon} className="size-4" />
      </Button>
    </View>
  );
}

function Meta({ item }: { item: Attachment }) {
  switch (item.state) {
    case 'uploading':
      return (
        <>
          <Text className="text-xs text-muted-foreground">
            Uploading… {item.percent}%
          </Text>
          <View className="h-1 overflow-hidden rounded-full bg-muted">
            <View
              className="h-full bg-primary"
              style={{ width: `${item.percent}%` }}
            />
          </View>
        </>
      );
    case 'done':
      return (
        <Text className="text-xs text-muted-foreground">
          {fileSize(item.file.size)}
        </Text>
      );
    case 'failed':
      return (
        <Text className="text-xs text-destructive">
          {item.reason ?? 'Upload failed.'}
        </Text>
      );
    case 'too-large':
      return (
        <Text className="text-xs text-destructive">
          {fileSize(item.file.size)} is over the 10 MB limit.
        </Text>
      );
    case 'unsupported':
      return (
        <Text className="text-xs text-destructive">
          This file type isn’t supported.
        </Text>
      );
  }
}
