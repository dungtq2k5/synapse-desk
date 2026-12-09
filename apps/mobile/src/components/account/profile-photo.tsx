import {
  usersControllerConfirmAvatarV1,
  usersControllerDeleteAvatarV1,
  usersControllerPresignAvatarV1,
  type PresignAvatarDtoContentType,
  type UserResponseDto,
} from '@synapsedesk/api-client';
import { initials } from '@synapsedesk/client-logic';
import { AVATAR_MIME_TYPES, MAX_AVATAR_BYTES } from '@synapsedesk/contracts';
import {
  CameraIcon,
  CircleAlertIcon,
  ImageIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react-native';
import { useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  Image,
  View,
} from 'react-native';
import { CameraOff } from '@/components/attachments';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Sheet, SheetAction } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import {
  pickPhotos,
  sendFile,
  takePhoto,
  type Picked,
} from '@/lib/attachments';
import { cn } from '@/lib/utils';

const LIMITS = 'JPEG, PNG or WebP, up to 2 MB.';

type Problem = 'too-large' | 'failed' | 'camera-off';

/**
 * The profile photo, as the web's: change it from Photos or the camera (JPEG,
 * PNG or WebP, up to 2 MB), shown at once and uploaded straight to storage
 * with the presign's method and headers, then confirmed; or remove it, the
 * photo dimmed under a spinner meanwhile. The type and size are checked
 * before uploading. A failed or refused photo leaves the previous one.
 * `onChange` gets the person as the server answered.
 */
export function ProfilePhoto({
  user,
  onChange,
}: {
  user: UserResponseDto;
  onChange: (user: UserResponseDto) => void;
}) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [removing, setRemoving] = useState(false);

  const upload = async (file: Picked) => {
    if (!(AVATAR_MIME_TYPES as readonly string[]).includes(file.type)) {
      return setProblem('failed');
    }
    if (file.size > MAX_AVATAR_BYTES) return setProblem('too-large');

    setPreview(file.uri);
    setProgress(0);
    try {
      const signed = await usersControllerPresignAvatarV1({
        contentType: file.type as PresignAvatarDtoContentType,
        sizeBytes: file.size,
        fileName: file.name,
      });
      if (!signed.data) throw new Error('No upload URL');
      await sendFile(signed.data, file.uri, setProgress);
      const confirmed = await usersControllerConfirmAvatarV1({
        objectPath: signed.data.objectPath,
      });
      if (confirmed.data) onChange(confirmed.data);
      AccessibilityInfo.announceForAccessibility('Photo updated.');
    } catch (error) {
      console.warn('Uploading the photo failed', error);
      setProblem('failed');
    }
    setPreview(null);
    setProgress(null);
  };

  const choose = (pick: () => Promise<Picked[] | 'denied'>) => {
    setOpen(false);
    setProblem(null);
    void pick().then((picked) => {
      if (picked === 'denied') setProblem('camera-off');
      else if (picked[0]) void upload(picked[0]);
    });
  };

  const remove = async () => {
    setOpen(false);
    setRemoving(true);
    setProblem(null);
    try {
      const answer = await usersControllerDeleteAvatarV1();
      if (answer.data) onChange(answer.data);
      AccessibilityInfo.announceForAccessibility('Photo removed.');
    } catch (error) {
      console.warn('Removing the photo failed', error);
      setProblem('failed');
    }
    setRemoving(false);
  };

  const uploading = progress !== null;
  const hasPhoto = Boolean(user.avatarUrl);
  const source = preview ?? user.avatarUrl;
  const label = hasPhoto ? 'Change photo' : 'Upload photo';

  return (
    <View className="gap-4">
      <View
        testID="avatar"
        accessibilityLabel={`${user.fullName}’s photo`}
        accessibilityState={{ busy: removing || uploading }}
        className="size-[72px] items-center justify-center overflow-hidden rounded-full bg-secondary"
      >
        {source ? (
          <Image
            source={{ uri: source }}
            className={cn('size-full', removing && 'opacity-40')}
          />
        ) : (
          <Text className="text-xl font-medium text-secondary-foreground">
            {initials(user.fullName)}
          </Text>
        )}
        {removing && <ActivityIndicator className="absolute" />}
      </View>
      <View className="gap-2">
        <View className="flex-row flex-wrap items-center gap-2">
          <Button
            testID="change-photo"
            variant="outline"
            size="sm"
            disabled={uploading || removing}
            onPress={() => setOpen(true)}
          >
            <Icon as={UploadIcon} className="size-4" />
            <Text>{label}</Text>
          </Button>
          {hasPhoto && !uploading && (
            <Button
              testID="remove-photo"
              variant="ghost"
              size="sm"
              disabled={removing}
              onPress={() => void remove()}
            >
              <Icon as={Trash2Icon} className="size-4" />
              <Text>Remove</Text>
            </Button>
          )}
        </View>
        <Text className="text-sm text-muted-foreground">{LIMITS}</Text>
        {uploading && (
          <View className="gap-1.5">
            <View className="h-1 w-44 overflow-hidden rounded-full bg-muted">
              <View
                className="h-full bg-primary"
                style={{ width: `${progress}%` }}
              />
            </View>
            <Text className="text-sm text-muted-foreground">
              Uploading photo… {progress}%
            </Text>
          </View>
        )}
      </View>
      {problem === 'too-large' && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>That photo is too large</AlertTitle>
          <AlertDescription>Choose an image up to 2 MB.</AlertDescription>
        </Alert>
      )}
      {problem === 'failed' && (
        <Alert variant="destructive" icon={CircleAlertIcon}>
          <AlertTitle>Couldn’t upload your photo</AlertTitle>
          <AlertDescription>
            Check it’s a JPEG, PNG or WebP image, then try again.
          </AlertDescription>
        </Alert>
      )}
      {problem === 'camera-off' && <CameraOff />}
      <Sheet
        title={label}
        description={LIMITS}
        open={open}
        onClose={() => setOpen(false)}
      >
        <SheetAction
          label="Photos"
          icon={ImageIcon}
          onPress={() => choose(() => pickPhotos(1))}
        />
        <SheetAction
          label="Camera"
          icon={CameraIcon}
          onPress={() => choose(takePhoto)}
        />
        {hasPhoto && (
          <SheetAction
            label="Remove"
            icon={Trash2Icon}
            destructive
            onPress={() => void remove()}
          />
        )}
      </Sheet>
    </View>
  );
}
