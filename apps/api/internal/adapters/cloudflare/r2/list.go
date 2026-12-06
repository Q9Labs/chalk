package r2

import (
	"context"
	"fmt"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/s3"

	"github.com/q9labs/chalk/apps/api/internal/objectstorage"
)

type objectClient interface {
	PutObject(ctx context.Context, params *s3.PutObjectInput, optFns ...func(*s3.Options)) (*s3.PutObjectOutput, error)
	GetObject(ctx context.Context, params *s3.GetObjectInput, optFns ...func(*s3.Options)) (*s3.GetObjectOutput, error)
	HeadObject(ctx context.Context, params *s3.HeadObjectInput, optFns ...func(*s3.Options)) (*s3.HeadObjectOutput, error)
	DeleteObject(ctx context.Context, params *s3.DeleteObjectInput, optFns ...func(*s3.Options)) (*s3.DeleteObjectOutput, error)
	ListObjectsV2(ctx context.Context, params *s3.ListObjectsV2Input, optFns ...func(*s3.Options)) (*s3.ListObjectsV2Output, error)
}

func (s Store) ListObjectKeys(ctx context.Context, prefix string) ([]string, error) {
	if s.objects == nil {
		return nil, objectstorage.ErrStoreUnavailable
	}
	input := &s3.ListObjectsV2Input{Bucket: aws.String(s.bucket), Prefix: aws.String(prefix)}
	var keys []string
	for {
		output, err := s.objects.ListObjectsV2(ctx, input)
		if err != nil {
			return nil, providerError("list r2 objects", err)
		}
		if output == nil {
			return nil, fmt.Errorf("list r2 objects: %w", objectstorage.ErrProviderFailed)
		}
		for _, object := range output.Contents {
			if object.Key != nil {
				keys = append(keys, *object.Key)
			}
		}
		if !aws.ToBool(output.IsTruncated) {
			return keys, nil
		}
		if output.NextContinuationToken == nil || *output.NextContinuationToken == "" {
			return nil, fmt.Errorf("list r2 objects: %w", objectstorage.ErrProviderFailed)
		}
		input.ContinuationToken = output.NextContinuationToken
	}
}
