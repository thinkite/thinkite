import { Galeria } from "@nandorojo/galeria";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { File, Paths } from "expo-file-system";
import { useState } from "react";
import { Text, View } from "react-native";
import { getClient } from "@/lib/client";
import { Image } from "@/lib/styled";

let copies = 0;

/** Where the phone finds an image of a reply: a file of the computer is
 *  copied here first. Paths start in `directory`. */
export const imageSource = (url: string, directory: string | undefined) =>
  queryOptions({
    queryKey: ["replyImage", directory, url],
    queryFn: async () => {
      if (directory === undefined || /^[a-z][a-z\d+.-]*:/i.test(url))
        return url;
      const reply = await getClient().readFile(url, directory);
      const copy = new File(Paths.cache, `image-${Date.now()}-${copies++}.img`);
      await copy.write(await reply.arrayBuffer());
      return copy.uri;
    },
  });

const MAX_HEIGHT = 360;

/** An image on a line of its own. A tap opens it large. Until it is there,
 *  and if it can't be read, its description stands in its place. */
export function ReplyImage({
  url,
  altText,
  directory,
}: {
  url: string;
  altText: string;
  directory: string | undefined;
}) {
  const { data: uri } = useQuery(imageSource(url, directory));
  const [size, setSize] = useState({ width: 16, height: 10 });
  const ratio = size.width / size.height;
  if (uri === undefined)
    return (
      <Text className="text-base text-gray-500 dark:text-gray-400">
        {altText}
      </Text>
    );
  return (
    <View className="items-start">
      <Galeria urls={[uri]}>
        <Galeria.Image>
          <Image
            source={{ uri }}
            accessibilityLabel={altText}
            onLoad={(e) => setSize(e.source)}
            // The whole of it: a screenshot must not lose its edges.
            style={
              ratio < 1
                ? { height: MAX_HEIGHT, aspectRatio: ratio }
                : { width: "100%", aspectRatio: ratio }
            }
            className="rounded-lg bg-gray-100 dark:bg-gray-900"
          />
        </Galeria.Image>
      </Galeria>
    </View>
  );
}
