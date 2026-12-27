import { Image, type ImageSourcePropType, type ImageStyle, type StyleProp } from "react-native";
import { normalizeBotAvatarId, type BotAvatarId } from "../../../../packages/protocol-sdk/src/bot-avatars";

// Metro needs static paths. Harmony embeds these same assets as local data URLs.
const portraits = {
  bot: require("../../assets/bot-avatars/bot.jpg"),
  shield: require("../../assets/bot-avatars/shield.jpg"),
  search: require("../../assets/bot-avatars/search.jpg"),
  lock: require("../../assets/bot-avatars/lock.jpg"),
  flask: require("../../assets/bot-avatars/flask.jpg"),
  rocket: require("../../assets/bot-avatars/rocket.jpg"),
  package: require("../../assets/bot-avatars/package.jpg"),
  book: require("../../assets/bot-avatars/book.jpg"),
  target: require("../../assets/bot-avatars/target.jpg"),
  sun: require("../../assets/bot-avatars/sun.jpg"),
  wrench: require("../../assets/bot-avatars/wrench.jpg"),
  sparkles: require("../../assets/bot-avatars/sparkles.jpg")
} satisfies Record<BotAvatarId, ImageSourcePropType>;

export function BotAvatar({ avatar, size = 36, style }: {
  avatar?: string | null;
  size?: number;
  style?: StyleProp<ImageStyle>;
}) {
  return (
    <Image
      accessible={false}
      source={portraits[normalizeBotAvatarId(avatar)]}
      resizeMode="cover"
      style={[{ width: size, height: size, borderRadius: Math.round(size * 0.31) }, style]}
    />
  );
}
