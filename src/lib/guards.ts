export function isOneOf<
    T,
    K extends keyof NonNullable<T>,
    const V extends NonNullable<T>[K],
>(
    value: T,
    key: K,
    tags: readonly V[],
): value is Extract<NonNullable<T>, Record<K, V>> {
    return (
        value != null &&
        tags.some((tag) => tag === (value as NonNullable<T>)[key])
    );
}
